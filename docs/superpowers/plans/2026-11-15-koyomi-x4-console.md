# 管理システムを暦の設定に追従させる（REQ-KOYOMI X-4）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** yorisoi-console の機械審査（validator）と画面のエディタが、チャンネルの `talk.events.calendar` と `calendar.prefer`・`calendar.skip` を受け付け、選べるようにする（REQ-KOYOMI F-23・F-25 の管理システムの分）。

**Architecture:** 機械審査は platform の core-format（`StationValidator`）でパッケージを確かめているので、core-format を 2.33.0 に上げれば暦の確認が入る。画面の選択肢は `packages/protocol/src/vocabulary.json` に置き、validator の `VocabularyTest` が core-format と同じかを確かめる（DES-014 R-10）。そこに出来事 `calendar` と暦の種類を足す。画面の確認（`web/src/editor/check.ts`）と、新しいチャンネルの既定（`draft.ts`）、話し方の画面（`editor-fields.tsx`）を直す。

**Tech Stack:** Kotlin（validator、JVM 17、Gradle）、TypeScript・React（web）、vitest、JUnit 4

**Spec:** `yorisoi-platform/docs/requirements/REQ-KOYOMI.md`（F-20〜F-23・F-25、AC-7）、`yorisoi-platform/docs/contracts/API-CHANNEL-PACKAGE.md`（「暦の種類」・`calendar.prefer`・`calendar.skip`・V-28・V-29）、`yorisoi-console/docs/design/DES-014-package-editor.md`（R-9・R-10・RV-07）

## Global Constraints

- 暦の種類の値（JSON の綴り）と画面の名前: `sekki` 二十四節気、`kou` 七十二候、`zassetsu` 雑節、`sekku` 五節句・年中行事、`lunar` 旧暦の行事、`holiday` 国民の祝日、`moon` 月の満ち欠け、`rokuyou` 六曜、`kinenbi` 記念日、`regional` 地域ごとの行事（core-format の `CalendarKind` の並び）
- `talk.events.calendar` は任意で、書かなければ真。`chat` が偽なら暦も出ない（画面では、雑談を切ると暦の切り替えを押せなくする。季節の歌と同じ）
- `calendar.prefer`・`calendar.skip` はどちらも任意。それぞれ 0〜10 個、重複なし、両方に同じ種類は不可
- 必要な版（`minAppVersions`）は変えない（暦の雑談を出すのは core-format 2.33.0 以降のアプリだけで、古いアプリは暦を話さないため。API-CHANNEL-PACKAGE 移行メモ）
- コミットのメッセージは日本語、末尾に `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- yorisoi-console の `feat/channel-calendar` ブランチを main から切って作業する
- validator のビルドは `JAVA_HOME` を JDK 17 にして行う（この PC では `~/.jdks/jdk-17.0.20.1+1`）

## Review Focus

1. 画面で雑談を切ったチャンネル → 暦の切り替えが押せず、保存する `channel.json` でも暦は出ない扱いになること（Task 2）
2. `calendar` を書かない今のチャンネルを読み込んだ画面 → 確認の問題が出ず、暦の種類はすべて「ふつう」に見えること（Task 2 のテスト）
3. 画面で暦の種類を「ふつう」に戻した → `calendar.prefer`・`calendar.skip` から外れ、両方が空なら `calendar` 自体を残さない（空の `calendar` を書かない）こと（Task 2）
4. core-format の暦の種類が将来増えた → `VocabularyTest` が落ちて、画面の選択肢の追従漏れに気づくこと（Task 1 のテスト）
5. 機械審査が core-format 2.33.0 で、`prefer` と `skip` に同じ暦の種類を書いたチャンネルを `bad_value` で拒むこと（Task 1 のテスト）

---

### Task 1: 機械審査を core-format 2.33.0 にし、語彙に暦を足す（F-23）

**Files:**
- Modify: `validator/build.gradle.kts`（core-format の版）
- Modify: `packages/protocol/src/vocabulary.json`（`talkEvents`・`talkEventsOptional`・`calendarKinds`）
- Test: `validator/src/test/kotlin/console/validator/VocabularyTest.kt`
- Test: `validator/src/test/kotlin/console/validator/MachineReviewTest.kt`

**Interfaces:**
- Produces: `vocabulary.json` の `calendarKinds`（`{ "sekki": "二十四節気", … }`。値の並びは core-format の `CalendarKind`）。`talkEvents` の末尾と `talkEventsOptional` の末尾に `"calendar"`

- [ ] **Step 1: ブランチを切り、手元の Maven を用意する**

この PC には GitHub Packages を読む鍵（`read:packages`）がないので、validator が使う 3 つを手元の Maven に公開する（validator の `settings.gradle.kts` は `mavenLocal` を読む）:

```bash
cd yorisoi-console && git checkout main && git pull && git checkout -b feat/channel-calendar
export JAVA_HOME="$HOME/.jdks/jdk-17.0.20.1+1" ANDROID_HOME="$LOCALAPPDATA/Android/Sdk"
(cd ../yorisoi-platform && git checkout main && git pull && ./gradlew publishToMavenLocal)          # 2.33.0
(cd ../yorisoi-sanpoguide && git checkout main && git pull && ./gradlew :prompts:publishToMavenLocal -Pyorisoi.platformDir=../yorisoi-platform)   # 4.6.1
(cd ../yorisoi-cycleguide && git checkout main && git pull && ./gradlew :prompts:publishToMavenLocal -Pyorisoi.platformDir=../yorisoi-platform)   # 0.4.0
```

（両アプリの `gradle.properties` の `sanpoguidePromptsVersion`・`cycleguidePromptsVersion` が 4.6.1・0.4.0 であること。違えば validator の `build.gradle.kts` の版と合わせる）

- [ ] **Step 2: 失敗するテストを書く**

`VocabularyTest.kt` の `the lists are core-format's, in its order` に足す（import に `io.github.duwenji.yorisoi.core.format.CalendarKind`）:

```kotlin
        assertEquals(CalendarKind.entries.map { it.json }, map("calendarKinds").keys.toList())
```

（`map(...)` は `JSONObject.keys()` の順を返す。org.json の `JSONObject` は順を保たないので、順の比較が落ちるなら `keys.toList()` を `keys.sorted()` にし、期待側も `.sorted()` にする。並びは画面の表示の順なので、その場合は `vocabulary.json` を `CalendarKind` の順で書くことを、`vocabulary.json` の `$comment` に書き足す）

`MachineReviewTest.kt` の `values outside the ecosystem's lists are turned away (API-CHANNEL-PACKAGE V-24)` の次に足す:

```kotlin
    @Test
    fun `calendar kinds are core-format 2_33's - a kind both preferred and skipped is turned away (API-CHANNEL-PACKAGE V-28)`() {
        val both = manifest().put("calendar", JSONObject().put("prefer", JSONArray(listOf("kou"))).put("skip", JSONArray(listOf("kou"))))
        assertEquals(listOf("bad_value"), codes(MachineReview.review(upload, pkg(both), png())))
        val fine = manifest().put("calendar", JSONObject().put("prefer", JSONArray(listOf("kou"))).put("skip", JSONArray(listOf("rokuyou"))))
        assertEquals(emptyList<String>(), codes(MachineReview.review(upload, pkg(fine), png())))
    }
```

（`JSONArray` の import がなければ足す。`codes` が通ったときに空を返すかは、このファイルの `a signed package by the publisher, … passes with its samples` の書き方を見て合わせる）

- [ ] **Step 3: 失敗を確かめる**

Run: `cd validator && ./gradlew test`
Expected: コンパイルエラー（core-format 2.30.1 に `CalendarKind` がない）

- [ ] **Step 4: 直す**

`validator/build.gradle.kts` の `implementation("io.github.duwenji.yorisoi:core-format:2.30.1")` を `2.33.0` にする。

`packages/protocol/src/vocabulary.json`:
- `"talkEvents"` の末尾に `"calendar"` を足す（`[…, "song", "calendar"]`）
- `"talkEventsOptional"` の末尾に `"calendar"` を足す（`["preview", "chat", "song", "calendar"]`）
- `"talkEventsOptional"` の次に足す:

```json
  "calendarKinds": {
    "sekki": "二十四節気",
    "kou": "七十二候",
    "zassetsu": "雑節",
    "sekku": "五節句・年中行事",
    "lunar": "旧暦の行事",
    "holiday": "国民の祝日",
    "moon": "月の満ち欠け",
    "rokuyou": "六曜",
    "kinenbi": "記念日",
    "regional": "地域ごとの行事"
  },
```

- [ ] **Step 5: 通ることを確かめる**

Run: `cd validator && ./gradlew test`
Expected: PASS（ほかの validator のテストも、core-format 2.30.1→2.33.0 で変わらず通る。2.31〜2.33 の core-format の変更は暦の出来事と `calendar` だけ）

- [ ] **Step 6: コミット**

```bash
git add validator/build.gradle.kts packages/protocol/src/vocabulary.json validator/src/test
git commit -m "feat(validator): 機械審査を core-format 2.33.0 にし、画面の語彙に暦を足す（REQ-KOYOMI F-23）

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 2: 画面のエディタで暦を選べるようにする（F-25）

**Files:**
- Modify: `web/src/editor/check.ts`（`channel`）
- Modify: `web/src/editor/draft.ts`（`blankChannel`）
- Modify: `web/src/pages/publisher/editor-fields.tsx`（`TALK_EVENT`・`ChannelTalk`）
- Test: `web/test/editor.test.ts`

**Interfaces:**
- Consumes: `VOCABULARY.calendarKinds`・`talkEvents`・`talkEventsOptional`（Task 1）

- [ ] **Step 1: 依存を入れる**

```bash
cd yorisoi-console && npm ci
```

（node が 22 より前だと `engines` の警告が出る。警告だけで動けば進める。動かなければ ledger に書いて止める）

- [ ] **Step 2: 失敗するテストを書く**

`web/test/editor.test.ts` の `describe('the screen’s checks (R-9)', …)` の中、`find what the machine review would turn away` の次に足す:

```ts
  it('take the calendar kinds a channel puts first or leaves out, and find their problems (REQ-KOYOMI F-23)', () => {
    expect(check(withManifest(good(), ['calendar'], { prefer: ['kou'], skip: ['rokuyou'] }), ctx)).toEqual([]);
    expect(check(withManifest(good(), ['calendar'], { skip: ['rokuyou'] }), ctx)).toEqual([]);
    expect(where(withManifest(good(), ['calendar'], { prefer: ['kou'], skip: ['kou'] }))).toEqual(['話し方: 暦']);
    expect(where(withManifest(good(), ['calendar'], { skip: ['horoscope'] }))).toEqual(['話し方: 話さない暦']);
    expect(where(withManifest(good(), ['calendar'], { prefer: 'kou' }))).toEqual(['話し方: 先に話す暦']);
  });
```

`describe('the draft', …)` の中に足す:

```ts
  it('starts a channel with the calendar on, as the other optional events', () => {
    expect(getIn(blankChannel('kamakura-history', ACCOUNT, 1).manifest, ['talk', 'events', 'calendar'])).toBe(true);
  });
```

- [ ] **Step 3: 失敗を確かめる**

Run: `npx vitest run web/test/editor.test.ts`
Expected: 2 つの新しいテストが FAIL（`calendar` を確かめていない。`blankChannel` に `calendar` がない）

- [ ] **Step 4: `check.ts` を直す**

`channel` の、スポットの重なりを確かめる行（`if (both.length) …`）の次に足す:

```ts
  // calendar (platform REQ-KOYOMI F-21〜F-23): optional; each 0–10 kinds, none in both.
  const calendar = getIn(m, ['calendar']);
  if (calendar !== undefined) {
    const calendarKinds = Object.keys(V.calendarKinds);
    const prefer = getIn(m, ['calendar', 'prefer']);
    const skip = getIn(m, ['calendar', 'skip']);
    if (prefer !== undefined) list(out, '話し方: 先に話す暦', prefer, calendarKinds, 0, 10);
    if (skip !== undefined) list(out, '話し方: 話さない暦', skip, calendarKinds, 0, 10);
    const bothCalendar = strings(prefer).filter((k) => strings(skip).includes(k));
    if (bothCalendar.length) out.push({ where: '話し方: 暦', message: `先に話すと話さないを重ねられません: ${bothCalendar.join('・')}` });
  }
```

（`strings` は配列でない値に空を返すこと。返さないなら `Array.isArray(prefer) ? strings(prefer) : []` にする。`calendar` が物でないとき（文字列など）は、`getIn` が `undefined` を返して `prefer`・`skip` も `undefined` になり、確認が抜ける。そのときのため、`if (typeof calendar !== 'object' || calendar === null || Array.isArray(calendar)) out.push({ where: '話し方: 暦', message: '暦の設定の形が違います' })` を `if (calendar !== undefined)` の中の最初に置く）

`channel` の、出来事の確認の注釈 `// preview・chat・song may be left out…` を `// preview・chat・song・calendar may be left out: they are on then (platform REQ-NEARBY-TALK F-29, REQ-KOYOMI F-20).` にする。

- [ ] **Step 5: `draft.ts` を直す**

`blankChannel` の `events: { …, song: true }` を `events: { …, song: true, calendar: true }` にする。

- [ ] **Step 6: `editor-fields.tsx` を直す**

`TALK_EVENT` に `calendar: '暦（雑談の話題の 1 つ）',` を足す（`song` の次）。`talksOn` の注釈の `(preview・chat・song)` を `(preview・chat・song・calendar)` にする。

出来事のチェックボックスの `disabled={e === 'song' && !talksOn(m, 'chat')}` を次にする:

```tsx
disabled={(e === 'song' || e === 'calendar') && !talksOn(m, 'chat')}
```

`ChannelTalk` の中、`setKind` の次に足す:

```tsx
  const calendarPrefer = strs(getIn(m, ['calendar', 'prefer']));
  const calendarSkip = strs(getIn(m, ['calendar', 'skip']));
  const setCalendarKind = (kind: string, as: '' | 'prefer' | 'skip') => {
    const p = calendarPrefer.filter((k) => k !== kind);
    const s = calendarSkip.filter((k) => k !== kind);
    if (as === 'prefer') p.push(kind);
    if (as === 'skip') s.push(kind);
    // No empty calendar: a channel that changes nothing writes nothing (REQ-KOYOMI F-24).
    const next = { ...(p.length ? { prefer: p } : {}), ...(s.length ? { skip: s } : {}) };
    edit(withManifest(d, ['calendar'], Object.keys(next).length ? next : undefined));
  };
```

スポットの好みの `</fieldset>` の次に足す:

```tsx
      <fieldset disabled={!talksOn(m, 'chat') || !talksOn(m, 'calendar')}>
        <legend>暦の好み（雑談の話題の 1 つ。先に話す・話さない種類を、それぞれ 10 個まで）</legend>
        <table className="compact">
          <tbody>
            {Object.entries(V.calendarKinds).map(([kind, label]) => (
              <tr key={kind}>
                <td>{label} <code className="small">{kind}</code></td>
                <td>
                  <select value={calendarPrefer.includes(kind) ? 'prefer' : calendarSkip.includes(kind) ? 'skip' : ''} onChange={(e) => setCalendarKind(kind, e.target.value as '' | 'prefer' | 'skip')}>
                    <option value="">ふつう</option>
                    <option value="prefer">先に話す</option>
                    <option value="skip">話さない</option>
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </fieldset>
```

`withManifest(d, ['calendar'], undefined)` が項目を消すことを確かめる（`setIn(m, path, undefined)` が消すことは、既存のテスト `sets and reads nested fields without touching the others` が `talk.level` で確かめている）。

`editor-vocabulary.ts`（`./editor-vocabulary`）が `VOCABULARY` をそのまま出しているかを見る。項目を選んで出しているなら、`calendarKinds` も出す。

- [ ] **Step 7: 通ることを確かめる**

Run: `npx vitest run web/test/editor.test.ts && npm run typecheck`
Expected: PASS、型の誤りなし

- [ ] **Step 8: 全体のテスト**

Run: `npm test`
Expected: PASS

- [ ] **Step 9: コミット**

```bash
git add web
git commit -m "feat(web): チャンネルの画面で暦の出来事と、先に話す・話さない暦の種類を選べるようにする（REQ-KOYOMI F-25）

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

### Task 3: 手引き

**Files:**
- Modify: `docs/manual/publisher.md`（`talk.events` の行と、`calendar` の行）

- [ ] **Step 1: 手引きを直す**

`docs/manual/publisher.md` の `talk.events` の行の「`song`（季節の歌）は書かなければ話す。`chat` を切ると歌も流れない」を、「`song`（季節の歌）・`calendar`（暦の雑談）は書かなければ話す。`chat` を切ると歌も暦も出ない」にする。

同じ表の、スポットの `skip` の行（なければ `talk.events` の行）の次に足す:

```markdown
| `calendar` | 任意。暦の雑談で先に話す種類（`prefer`）・話さない種類（`skip`）。それぞれ 10 個まで、同じ種類を両方に書けない。種類は 二十四節気（`sekki`）・七十二候（`kou`）・雑節（`zassetsu`）・五節句と年中行事（`sekku`）・旧暦の行事（`lunar`）・国民の祝日（`holiday`）・月の満ち欠け（`moon`）・六曜（`rokuyou`）・記念日（`kinenbi`）・地域ごとの行事（`regional`）。暦の設定が効くのは、暦の雑談に対応したアプリの版から |
```

- [ ] **Step 2: コミット**

```bash
git add docs/manual/publisher.md
git commit -m "docs: チャンネル提供者の手引きに暦の設定を足す（REQ-KOYOMI F-25）

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## 終わったあと

- push・PR・マージは開発者の確認のあとで。validator の CI は GitHub Packages の core-format 2.33.0 を読む（公開済み）
- 両アプリ（X-5・X-6）では、組み込みのチャンネルの `calendar` を F-25 の例に合わせて見直す（例: 自然は `kou`・`sekki` を先にし `kinenbi` を外す）
