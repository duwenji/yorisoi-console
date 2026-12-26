import { QueryCommand, type TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { Schemas } from '@yorisoi-console/api-types';
import { b64url } from '@yorisoi-console/protocol';
import { auditItem, notifyAfter, type Deps } from './deps.js';
import { fail, ifMatch, json, object, requireOperator, requiredText, text, withEtag, type Request, type Response } from './http.js';
import { myPublisher, ownedBy, provenKey, transact } from './publisher.js';
import { get, loadPublisher, namesOf, page, type Item } from './shared.js';
import { ulid } from './util.js';

/**
 * Moving a publisher to a new key when the old one is lost or leaked (ARCH-001 A-15, API-001 C-11,
 * DES-006): the publisher binds a new key and asks; an operator checks who they are by another
 * route and approves. All the publisher's channels move together.
 */

type TransactItems = NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]['TransactItems']>;

const REASONS = ['lost', 'leaked', 'other'] as const;
const PENDING = ['uploading', 'validating', 'awaiting_review', 'in_review'];
/** How long the list carries `publisherChange` after the first version with the new key (API-CHANNEL-LIST P-9). */
export const PUBLISHER_CHANGE_DAYS = 90;

export function transferView(item: Item): Schemas['KeyTransfer'] {
  const v = item.verification as { method: string; detail: string } | undefined;
  return {
    transferId: String(item.transferId),
    publisherId: String(item.publisherId),
    fromAccountId: String(item.fromAccountId),
    toAccountId: String(item.toAccountId),
    reason: item.reason as Schemas['KeyTransfer']['reason'],
    publicReason: String(item.publicReason),
    ...(item.note ? { note: String(item.note) } : {}),
    state: item.state as Schemas['KeyTransferState'],
    ...(v ? { verification: { method: v.method, detail: v.detail } } : {}),
    ...(item.decisionReason ? { decisionReason: String(item.decisionReason) } : {}),
    ...(item.returnedSubmissions ? { returnedSubmissions: item.returnedSubmissions as string[] } : {}),
    rev: Number(item.rev),
    requestedAt: String(item.requestedAt),
    ...(item.decidedAt ? { decidedAt: String(item.decidedAt) } : {}),
  };
}

async function loadTransfer(deps: Deps, publisherId: string, transferId: string): Promise<Item> {
  return (await get(deps, `PUB#${publisherId}`, `TRANSFER#${transferId}`)) ?? fail('not_found', `no key transfer ${transferId}`);
}

/** Ends a requested transfer: the transfer, its new key and the publisher's lock, in one go. */
function closeItems(deps: Deps, transfer: Item, rev: number, state: 'approved' | 'rejected' | 'cancelled', at: string, extra: Record<string, unknown>, from = 'requested'): TransactItems {
  const publisherId = String(transfer.publisherId);
  const sets = Object.keys(extra).map((k) => `${k} = :${k}`);
  return [
    {
      Update: {
        TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: `TRANSFER#${String(transfer.transferId)}` },
        UpdateExpression: `SET #s = :to, decidedAt = :now, updatedAt = :now, rev = rev + :one${sets.map((x) => `, ${x}`).join('')} REMOVE GSI2PK, GSI2SK`,
        ConditionExpression: 'rev = :rev AND #s = :requested', ExpressionAttributeNames: { '#s': 'state' },
        ExpressionAttributeValues: { ':to': state, ':requested': from, ':now': at, ':one': 1, ':rev': rev, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`:${k}`, v])) },
      },
    },
    ...(state === 'approved'
      ? []
      : [
          {
            Update: {
              TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: `KEY#${String(transfer.toAccountId)}` },
              UpdateExpression: 'SET #s = :unbound, unboundAt = :now, unboundReason = :why', ExpressionAttributeNames: { '#s': 'status' },
              ExpressionAttributeValues: { ':unbound': 'unbound', ':now': at, ':why': state === 'rejected' ? 'transfer_rejected' : 'transfer_cancelled' },
            },
          },
          {
            Update: {
              TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: 'PUB' },
              UpdateExpression: 'SET updatedAt = :now, rev = rev + :one REMOVE pendingTransferId', ConditionExpression: 'pendingTransferId = :tid',
              ExpressionAttributeValues: { ':now': at, ':one': 1, ':tid': transfer.transferId },
            },
          },
        ]),
  ];
}

// ---- the publisher ----

export async function requestKeyTransfer(deps: Deps, req: Request): Promise<Response> {
  const pub = await myPublisher(deps, req);
  const publisherId = String(pub.publisherId);
  if (pub.status !== 'active') fail('publisher_not_active', `the publisher is ${String(pub.status)}`);
  if (!pub.activeAccountId) fail('invalid_state', 'bind a first key instead');
  if (pub.pendingTransferId) fail('transfer_pending', `transfer ${String(pub.pendingTransferId)} is pending`);
  const body = object(req.body);
  const reason = body.reason;
  if (!REASONS.includes(reason as never)) fail('invalid_request', 'reason must be lost, leaked or other', [{ path: '/reason', message: REASONS.join(', ') }]);
  const publicReason = requiredText(body, 'publicReason', { max: 60 });
  const note = text(body, 'note', { max: 2000, optional: true, min: 0 });
  const { nonce, publicKey, account } = await provenKey(deps, pub, body);

  const at = deps.now().toISOString();
  const transferId = ulid(deps.now().getTime());
  const item = {
    PK: `PUB#${publisherId}`, SK: `TRANSFER#${transferId}`, type: 'transfer', transferId, publisherId,
    fromAccountId: String(pub.activeAccountId), toAccountId: account, reason, publicReason, ...(note ? { note } : {}),
    state: 'requested', rev: 1, requestedAt: at, updatedAt: at,
    GSI1PK: 'TRANSFERS', GSI1SK: `${at}#${transferId}`, GSI2PK: 'QUEUE#TRANSFER', GSI2SK: `${at}#${transferId}`,
  };
  await transact(
    deps,
    [
      { Delete: { TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: `CHALLENGE#${nonce}` }, ConditionExpression: 'attribute_exists(PK)' } },
      { Put: { TableName: deps.table, Item: { PK: `ACCOUNT#${account}`, SK: 'ACCOUNT', type: 'account', publisherId }, ConditionExpression: 'attribute_not_exists(PK)' } },
      { Put: { TableName: deps.table, Item: { PK: `PUB#${publisherId}`, SK: `KEY#${account}`, type: 'publisher-key', accountId: account, publicKey: b64url.encode(publicKey), status: 'pending_transfer', boundAt: at } } },
      { Put: { TableName: deps.table, Item: item } },
      {
        Update: {
          TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: 'PUB' },
          UpdateExpression: 'SET pendingTransferId = :tid, updatedAt = :now, rev = rev + :one',
          ConditionExpression: '#s = :active AND activeAccountId = :from AND attribute_not_exists(pendingTransferId)', ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':tid': transferId, ':active': 'active', ':from': pub.activeAccountId, ':now': at, ':one': 1 },
        },
      },
      auditItem(deps, req.caller, { action: 'transfer.request', target: `PUB#${publisherId}`, detail: { transferId, from: pub.activeAccountId, to: account, reason } }),
    ],
    { 0: ['challenge_invalid', 'the challenge was already used'], 1: ['account_id_taken', `${account} is or was used by a publisher`], 4: ['transfer_pending', 'a key transfer was requested meanwhile'] },
  );
  return withEtag(201, transferView(item));
}

export async function listMyKeyTransfers(deps: Deps, req: Request): Promise<Response> {
  const pub = await myPublisher(deps, req);
  const out = await deps.db.send(
    new QueryCommand({
      TableName: deps.table, KeyConditionExpression: 'PK = :pk AND begins_with(SK, :t)', ScanIndexForward: false,
      ExpressionAttributeValues: { ':pk': `PUB#${String(pub.publisherId)}`, ':t': 'TRANSFER#' },
    }),
  );
  return json(200, { items: (out.Items ?? []).map(transferView) });
}

export async function cancelKeyTransfer(deps: Deps, req: Request): Promise<Response> {
  const pub = await myPublisher(deps, req);
  const rev = ifMatch(req);
  const transfer = await loadTransfer(deps, String(pub.publisherId), req.params.transferId!);
  if (transfer.rev !== rev) fail('precondition_failed', `the transfer is at rev ${String(transfer.rev)}`);
  if (transfer.state !== 'requested') fail('invalid_state', `the transfer is ${String(transfer.state)}`);
  const at = deps.now().toISOString();
  await transact(
    deps,
    [
      ...closeItems(deps, transfer, rev, 'cancelled', at, {}),
      auditItem(deps, req.caller, { action: 'transfer.cancel', target: `PUB#${String(pub.publisherId)}`, detail: { transferId: transfer.transferId } }),
    ],
    { 0: ['precondition_failed', 'changed by someone else; read it again'] },
  );
  return withEtag(200, transferView(await loadTransfer(deps, String(pub.publisherId), String(transfer.transferId))));
}

// ---- the operator ----

/** The requested ones oldest first (the queue), or any state newest first. */
export async function listKeyTransfers(deps: Deps, req: Request): Promise<Response> {
  requireOperator(req);
  const state = req.query.state ?? 'requested';
  if (!['requested', 'approving', 'approved', 'rejected', 'cancelled'].includes(state)) fail('invalid_request', 'unknown state', [{ path: 'state', message: 'requested, approving, approved, rejected or cancelled' }]);
  const { items, nextCursor } =
    state === 'requested'
      ? await page(deps, req, { IndexName: 'GSI2', KeyConditionExpression: 'GSI2PK = :q', ExpressionAttributeValues: { ':q': 'QUEUE#TRANSFER' } })
      : await page(deps, req, {
          IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :t', FilterExpression: '#s = :s', ScanIndexForward: false,
          ExpressionAttributeNames: { '#s': 'state' }, ExpressionAttributeValues: { ':t': 'TRANSFERS', ':s': state },
        });
  const names = await namesOf(deps, items.map((i) => `PUB#${String(i.publisherId)}`));
  return json(200, {
    items: items.map((i) => {
      const publisherName = names.get(`PUB#${String(i.publisherId)}`);
      return { ...transferView(i), ...(publisherName ? { publisherName } : {}) };
    }),
    nextCursor,
  });
}

async function loadForDecision(deps: Deps, req: Request, states = ['requested']) {
  requireOperator(req);
  const rev = ifMatch(req);
  const transfer = await loadTransfer(deps, req.params.publisherId!, req.params.transferId!);
  if (transfer.rev !== rev) fail('precondition_failed', `the transfer is at rev ${String(transfer.rev)}`);
  if (!states.includes(String(transfer.state))) fail('invalid_state', `the transfer is ${String(transfer.state)}`);
  return { transfer, rev };
}

/**
 * Approves a transfer (DM-001 移し替えの承認): the new key becomes the publisher's, the old one is
 * unbound, pending submissions (signed with the old key) are returned, and every channel with an
 * approved version records the change for the list (`publisherChange`, from the account the
 * listed version names). The list carries it once a version with the new key is approved.
 *
 * DynamoDB takes at most 100 writes at once, so it goes in steps (DM-001): the transfer is marked
 * `approving`, each collection and channel moves in its own write (marked `movedBy`), and the last
 * write approves it. Approving again carries on a call that stopped part way.
 */
export async function approveKeyTransfer(deps: Deps, req: Request): Promise<Response> {
  const { transfer, rev } = await loadForDecision(deps, req, ['requested', 'approving']);
  const publisherId = String(transfer.publisherId);
  const transferId = String(transfer.transferId);
  const pub = await loadPublisher(deps, publisherId);
  if (pub.pendingTransferId !== transferId) fail('invalid_state', 'the publisher is not waiting for this transfer');

  let at = String(transfer.approvingAt ?? '');
  let verification = transfer.verification as Record<string, unknown> | undefined;
  let approvingRev = rev;
  if (transfer.state === 'requested') {
    const input = object(object(req.body).verification);
    const method = requiredText(input, 'method', { max: 100 });
    const detail = requiredText(input, 'detail', { max: 2000 });
    at = deps.now().toISOString();
    verification = { method, detail, verifiedAt: at, operatorSub: req.caller.sub };
    await transact(
      deps,
      [
        {
          Update: {
            TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: `TRANSFER#${transferId}` },
            UpdateExpression: 'SET #s = :approving, approvingAt = :at, verification = :v, returnedSubmissions = :none, updatedAt = :at, rev = rev + :one',
            ConditionExpression: 'rev = :rev AND #s = :requested', ExpressionAttributeNames: { '#s': 'state' },
            ExpressionAttributeValues: { ':approving': 'approving', ':requested': 'requested', ':at': at, ':v': verification, ':none': [], ':one': 1, ':rev': rev },
          },
        },
        auditItem(deps, req.caller, { action: 'transfer.approving', target: `PUB#${publisherId}`, reason: method, detail: { transferId } }),
      ],
      { 0: ['precondition_failed', 'changed by someone else; read it again'] },
    );
    approvingRev = rev + 1;
  }

  const stillApproving: TransactItems[number] = {
    ConditionCheck: {
      TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: `TRANSFER#${transferId}` },
      ConditionExpression: '#s = :approving', ExpressionAttributeNames: { '#s': 'state' }, ExpressionAttributeValues: { ':approving': 'approving' },
    },
  };
  const message = 'チャンネル提供者の鍵が移し替えられたため差し戻しました。新しい鍵で署名し直して申請してください。';
  const channels = await ownedBy(deps, publisherId, 'CH#');
  const collections = await ownedBy(deps, publisherId, 'COL#');
  // Its collections move with it, as its channels do (DM-001, API-CHANNEL-LIST P-13).
  for (const [kind, owned] of [['collection', collections], ['channel', channels]] as const) {
    for (const found of owned) {
      const id = String(kind === 'channel' ? found.channelId : found.collectionId);
      const pk = kind === 'channel' ? `CH#${id}` : `COL#${id}`;
      const item = await get(deps, pk, kind === 'channel' ? 'CH' : 'COL');
      if (!item || item.movedBy === transferId) continue;
      const items: TransactItems = [];
      const sets = ['movedBy = :tid', 'updatedAt = :now', 'rev = rev + :one'];
      const values: Record<string, unknown> = { ':tid': transferId, ':now': at, ':one': 1, ':rev': item.rev };
      // From the account the listed version names: the one the app holds.
      const listedBy = kind === 'channel'
        ? (item.latestApproved as { publisher?: string } | undefined)?.publisher
        : (item.latestApproved as { producer?: string } | undefined)?.producer;
      if (listedBy) {
        sets.push(kind === 'channel' ? 'publisherChange = :pc' : 'producerChange = :pc');
        values[':pc'] = { from: listedBy, at, reason: String(transfer.publicReason) };
      }
      const archives: string[] = [];
      if (item.pendingSubmissionId) {
        const sid = String(item.pendingSubmissionId);
        const sub = await get(deps, pk, `SUB#${sid}`);
        if (sub && PENDING.includes(String(sub.state))) {
          items.push(
            {
              Update: {
                TableName: deps.table, Key: { PK: pk, SK: `SUB#${sid}` },
                UpdateExpression: 'SET #s = :returned, decision = :d, decidedAt = :now, updatedAt = :now, rev = rev + :one REMOVE GSI2PK, GSI2SK, #ttl',
                ConditionExpression: '#s = :was', ExpressionAttributeNames: { '#s': 'state', '#ttl': 'ttl' },
                ExpressionAttributeValues: { ':returned': 'returned', ':was': sub.state, ':d': { action: 'return', findings: [], message, at }, ':now': at, ':one': 1 },
              },
            },
            {
              Update: {
                TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: `TRANSFER#${transferId}` },
                UpdateExpression: 'SET returnedSubmissions = list_append(returnedSubmissions, :sid)',
                ConditionExpression: '#s = :approving', ExpressionAttributeNames: { '#s': 'state' }, ExpressionAttributeValues: { ':sid': [sid], ':approving': 'approving' },
              },
            },
          );
          archives.push(String(sub.intakeKey));
          if (kind === 'channel') archives.push(String(sub.iconIntakeKey));
        }
      }
      items.push({
        Update: {
          TableName: deps.table, Key: { PK: pk, SK: kind === 'channel' ? 'CH' : 'COL' },
          UpdateExpression: `SET ${sets.join(', ')}${item.pendingSubmissionId ? ' REMOVE pendingSubmissionId' : ''}`,
          ConditionExpression: 'rev = :rev', ExpressionAttributeValues: values,
        },
      });
      // A write can name the transfer only once: it is updated when a submission is returned, otherwise checked.
      await transact(deps, archives.length ? items : [...items, stillApproving], {});
      for (const key of archives) await deps.archiveUpload(key).catch(() => undefined);
    }
  }

  const returned = ((await loadTransfer(deps, publisherId, transferId)).returnedSubmissions as string[] | undefined) ?? [];
  await transact(
    deps,
    [
      ...closeItems(deps, transfer, approvingRev, 'approved', at, {}, 'approving'),
      {
        Update: {
          TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: `KEY#${String(transfer.toAccountId)}` },
          UpdateExpression: 'SET #s = :active', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':active': 'active' },
        },
      },
      {
        Update: {
          TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: `KEY#${String(transfer.fromAccountId)}` },
          UpdateExpression: 'SET #s = :unbound, unboundAt = :now, unboundReason = :why', ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':unbound': 'unbound', ':now': at, ':why': 'transferred' },
        },
      },
      {
        Update: {
          TableName: deps.table, Key: { PK: `PUB#${publisherId}`, SK: 'PUB' },
          UpdateExpression: 'SET activeAccountId = :to, updatedAt = :now, rev = rev + :one REMOVE pendingTransferId',
          ConditionExpression: 'pendingTransferId = :tid AND activeAccountId = :from',
          ExpressionAttributeValues: { ':to': transfer.toAccountId, ':from': transfer.fromAccountId, ':tid': transferId, ':now': at, ':one': 1 },
        },
      },
      auditItem(deps, req.caller, {
        action: 'transfer.approve', target: `PUB#${publisherId}`, reason: String(verification?.method ?? ''),
        detail: { transferId, from: transfer.fromAccountId, to: transfer.toAccountId, returned, channels: channels.map((c) => c.channelId), collections: collections.map((c) => c.collectionId) },
      }),
    ],
    { 0: ['precondition_failed', 'changed by someone else; read it again'] },
  );
  await deps.requestPublish('transfer');
  await notifyAfter(deps, { event: 'transfer.approved', publisherId, transferId, returned: returned.length });
  return withEtag(200, transferView(await loadTransfer(deps, publisherId, transferId)));
}

export async function rejectKeyTransfer(deps: Deps, req: Request): Promise<Response> {
  const { transfer, rev } = await loadForDecision(deps, req);
  const reason = requiredText(object(req.body), 'reason', { max: 500 });
  const publisherId = String(transfer.publisherId);
  const at = deps.now().toISOString();
  await transact(
    deps,
    [
      ...closeItems(deps, transfer, rev, 'rejected', at, { decisionReason: reason }),
      auditItem(deps, req.caller, { action: 'transfer.reject', target: `PUB#${publisherId}`, reason, detail: { transferId: transfer.transferId } }),
    ],
    { 0: ['precondition_failed', 'changed by someone else; read it again'] },
  );
  await notifyAfter(deps, { event: 'transfer.rejected', publisherId, transferId: String(transfer.transferId), message: reason });
  return withEtag(200, transferView(await loadTransfer(deps, publisherId, String(transfer.transferId))));
}
