/**
 * A model the operator may switch to (API-AI-RELAY R-5), processed in Japan: a model Bedrock runs
 * in Tokyo itself, or a jp inference profile (Tokyo and Osaka).
 */
export interface RelayModel {
  id: string;
  /** What the relay passes as `modelId`: the model in Tokyo, or the jp inference profile. */
  profile: string;
  /** The foundation model, which the role must also be allowed to call behind a profile. */
  foundationModel: string;
  inferenceProfile: boolean;
  /** Bedrock's price in Tokyo (or for the jp profile), USD per million tokens, for the month's spend (R-10). */
  price: { inputPerMTok: number; outputPerMTok: number };
}

/** Settings of the operator's AI relay in one account (platform API-AI-RELAY). */
export interface RelayConfig {
  name: 'dev' | 'prod';
  /** Optional: when set, the stack is pinned to this account. */
  account?: string;
  region: 'ap-northeast-1';
  /** The models the operator may switch to in Parameter Store; the role may call only these. */
  models: RelayModel[];
  /** The speaker's model (`guide`・`chat`) the relay starts with, and uses when the parameter names no model in `models`. */
  model: string;
  /** The preparer's model (`agent`; platform AGENT A-16), likewise. */
  agentModel: string;
  /** The hint maker's model (`hints`; AGENT A-16), likewise. */
  hintsModel: string;
  /** The reviewer's model (`review`; platform TALK-QUALITY C-9), likewise. */
  reviewModel: string;
  /** The first value of the most rewrites after a review (0–5; 0 is no review, TALK-QUALITY C-12). */
  reviewMaxRounds: number;
  /** Apps that may open a session. */
  packages: string[];
  /**
   * The Secrets Manager secret with the Google service account (JSON) that decodes Play Integrity
   * tokens. Absent on the development relay, which doesn't check them (API-AI-RELAY AR-4).
   */
  integritySecretName?: string;
  /** The first value of the free plan's daily limit (5–300; the operator changes it in Parameter Store, R-14). */
  dailyLimit: number;
  /** The first value of たっぷりプラン's daily limit (5–300, R-2, R-14). */
  plusLimit: number;
  /** The subscriptions that are たっぷりプラン (R-21). */
  plusProducts: string[];
  /**
   * The Secrets Manager secret with the Google service account (JSON) that reads and acknowledges Play
   * subscriptions (R-20), put in by hand. Until it is there, POST /v1/plan answers upstream_error.
   */
  playBillingSecretName: string;
  /** Whether a license tester's purchase counts (R-19). */
  acceptTestPurchases: boolean;
  /** The first value of the month's budget in USD (T-7), and the one used when the parameter is bad. */
  monthlyBudgetUsd: number;
  /** AWS WAF on the API, limiting requests per source address (R-9 ③; about 7 USD a month). */
  waf: boolean;
  /** Where the key for install hashes comes from: a secret, or a value made at synthesis (AR-2). */
  installKey: 'secret' | 'environment';
  /** Whether yesterday's distribution of calls is kept every night (ARCH-001); development's isn't. */
  scheduled: boolean;
  /**
   * Whether the spot tiles' stack (`YorisoiSpotTiles-<env>`) is in this account: the relay then looks for spots'
   * articles by place into its bucket (platform REQ-SPOT-REFERENCES F-29〜F-37), reading the bucket from Parameter
   * Store, and must be deployed after it. The operator's switch starts off (F-36).
   */
  spotTiles: boolean;
  /** Where alarms go. */
  alarmEmail?: string;
  /** The name it answers at in production (ARCH-001 A-24); development uses the AWS names. */
  domainName?: string;
}

/**
 * The models the operator may choose per use (API-AI-RELAY R-5): DeepSeek V3.2 for the speaker, Qwen3 235B
 * for the preparer and Kimi K2.5 for the hint maker (platform AGENT A-16), all in Tokyo, and Claude Haiku 4.5
 * for the reviewer (TALK-QUALITY C-9) and to switch to. Prices are Bedrock's standard ones in Tokyo (Pricing API, 2026-11-22).
 */
export const MODELS: RelayModel[] = [
  {
    id: 'deepseek-v3-2',
    profile: 'deepseek.v3.2',
    foundationModel: 'deepseek.v3.2',
    inferenceProfile: false,
    price: { inputPerMTok: 0.74, outputPerMTok: 2.22 },
  },
  {
    id: 'haiku-4-5',
    profile: 'jp.anthropic.claude-haiku-4-5-20251001-v1:0',
    foundationModel: 'anthropic.claude-haiku-4-5-20251001-v1:0',
    inferenceProfile: true,
    price: { inputPerMTok: 1.1, outputPerMTok: 5.5 },
  },
  {
    id: 'qwen3-235b',
    profile: 'qwen.qwen3-235b-a22b-2507-v1:0',
    foundationModel: 'qwen.qwen3-235b-a22b-2507-v1:0',
    inferenceProfile: false,
    price: { inputPerMTok: 0.27, outputPerMTok: 1.06 },
  },
  {
    id: 'kimi-k2-5',
    profile: 'moonshotai.kimi-k2.5',
    foundationModel: 'moonshotai.kimi-k2.5',
    inferenceProfile: false,
    price: { inputPerMTok: 0.72, outputPerMTok: 3.6 },
  },
];

export const relayConfigs: Record<RelayConfig['name'], RelayConfig> = {
  dev: {
    name: 'dev',
    scheduled: false,
    region: 'ap-northeast-1',
    models: MODELS,
    // The speaker (guide, chat): Qwen3, answering in a few seconds; DeepSeek V3.2 took up to a minute on Bedrock and ran past the 28 s timeout.
    model: 'qwen3-235b',
    agentModel: 'qwen3-235b',
    hintsModel: 'kimi-k2-5',
    reviewModel: 'qwen3-235b',
    reviewMaxRounds: 3,
    packages: ['io.github.duwenji.yorisoi.sanpoguide', 'io.github.duwenji.yorisoi.cycleguide', 'io.github.duwenji.yorisoi.tabiguide'],
    dailyLimit: 30,
    plusLimit: 200,
    plusProducts: ['plus'],
    playBillingSecretName: 'yorisoi-ai-relay/dev/play-billing',
    acceptTestPurchases: true,
    monthlyBudgetUsd: 10,
    // Development keeps cost to the minimum: no WAF, and a key that changes with each deploy.
    waf: false,
    installKey: 'environment',
    spotTiles: true,
    alarmEmail: 'tofumiyoshi@gmail.com',
  },
  prod: {
    name: 'prod',
    scheduled: true,
    region: 'ap-northeast-1',
    domainName: 'relay.yorisoi-guide.com',
    models: MODELS,
    // The speaker (guide, chat): Qwen3, answering in a few seconds; DeepSeek V3.2 took up to a minute on Bedrock and ran past the 28 s timeout.
    model: 'qwen3-235b',
    agentModel: 'qwen3-235b',
    hintsModel: 'kimi-k2-5',
    reviewModel: 'qwen3-235b',
    reviewMaxRounds: 3,
    packages: ['io.github.duwenji.yorisoi.sanpoguide', 'io.github.duwenji.yorisoi.cycleguide', 'io.github.duwenji.yorisoi.tabiguide'],
    integritySecretName: 'yorisoi-ai-relay/prod/play-integrity',
    dailyLimit: 30,
    plusLimit: 200,
    plusProducts: ['plus'],
    playBillingSecretName: 'yorisoi-ai-relay/prod/play-billing',
    acceptTestPurchases: false,
    // ARCH-001 A-27: raised once the daily counts (H-9) show the need.
    monthlyBudgetUsd: 30,
    waf: true,
    installKey: 'secret',
    spotTiles: true,
    // ARCH-001 A-27.
    alarmEmail: 'alerts@yorisoi-guide.com',
  },
};
