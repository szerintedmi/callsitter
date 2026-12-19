import { upgradeWebSocket, websocket } from "@hono/bun";
import { join } from "node:path";
import { watchConfig, YamlDirSource } from "../adapters/config/yaml-fs";
import { JevClassifier } from "../adapters/jev/classifier";
import { JevReferee } from "../adapters/jev/referee";
import { LunaAgent } from "../adapters/luna/agent";
import { OpenAiLiveAgent } from "../adapters/openai-live/session";
import { OpenAiSip } from "../adapters/openai-live/sip";
import { OpenAiWebRtc } from "../adapters/openai-live/webrtc";
import { FsBlobStore } from "../adapters/storage/fs-blob";
import { FsRecordingStore } from "../adapters/storage/fs-recording";
import { LameCompressor } from "../adapters/storage/lame-compressor";
import { openSqlite, SqliteRepo } from "../adapters/storage/sqlite";
import { TelegramBot } from "../adapters/telegram/bot";
import { TelnyxApi } from "../adapters/telnyx/api";
import { TelnyxVerifier } from "../adapters/telnyx/signature";
import { CallManager } from "../core/call-manager";
import { GreetingCache } from "../core/greeting";
import { ConfigStore, loadConfig, publicChatConfig, type AppConfig } from "../core/config";
import { MemoryEventBus } from "../core/event-bus";
import { logger } from "../core/log";
import { OwnerDesk } from "../core/owner-desk";
import { verifyInitData } from "../core/telegram-auth";
import type { OwnerButtonPress, OwnerMessage } from "../core/ports";
import type { CallMeta } from "../core/types";
import { attachPersistence } from "../core/persist";
import { createApp } from "../web/app";
import { controlRoutes } from "../web/control";
import { LogBuffer } from "../web/debug-log";
import { BrowserSipCalls } from "../web/openai-sip";
import { BrowserCalls, routeTelephony, type BrowserSipDeps } from "../web/test-call";
import { clientAssets } from "./client-assets";
import { demoMedia } from "./demo-media";
import { readEnv, adminAuthFrom, publicHostOf } from "./env";
import { LogFiles, startLogging } from "./logging";

const env = readEnv();

// Log lines go to stdout, the test-call page's debug panel and DATA_DIR/logs (config/logging.yaml).
const debugLog = new LogBuffer();
const logFiles = new LogFiles(join(env.DATA_DIR, "logs"));
startLogging(debugLog, logFiles);
const log = logger("startup");
// Bun exits on both anyway; this gets them into the log files first.
process.on("uncaughtException", (err) => {
  logger("crash").error("uncaught exception", { err });
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  logger("crash").error("unhandled rejection", { err });
  process.exit(1);
});

const configVars = { ownerName: env.OWNER_NAME, agentLanguages: env.AGENT_LANGUAGES };
const config = new ConfigStore(await loadConfig(new YamlDirSource(env.CONFIG_DIR), configVars));
if (env.CONFIG_WATCH) watchConfig(env.CONFIG_DIR, config, configVars);

const pruneLogs = () => {
  const days = config.get().logging.retention_days;
  try {
    const gone = logFiles.prune(days);
    if (gone.length) logger("logging").info(`deleted ${gone.length} log files older than ${days} days`);
  } catch (err) {
    logger("logging").warn("pruning log files failed", { err });
  }
};
pruneLogs();
setInterval(pruneLogs, 24 * 60 * 60 * 1000);

// Telegram to the owner (env.ts checks both are set, or neither); otherwise there are no status
// messages or steering, and Luna isn't offered the tool. With TELEGRAM_PUBLIC_CHAT_ID, the same
// bot also talks to a second chat, for public-page calls; otherwise they go to the main one.
const telegram =
  env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
    ? new TelegramBot({ botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID })
    : undefined;
const publicTelegram =
  env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_PUBLIC_CHAT_ID
    ? new TelegramBot({ botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_PUBLIC_CHAT_ID })
    : undefined;
if (!telegram) log.warn("Telegram to owner disabled (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID not set)");
else if (!telegram.canListen) log.warn("Telegram steering off: TELEGRAM_CHAT_ID is a channel, which can't message the bot");
if (publicTelegram && !publicTelegram.canListen) {
  log.warn("Telegram steering off for public calls: TELEGRAM_PUBLIC_CHAT_ID is a channel, which can't message the bot");
}
// Owner takeover (telegram.yaml takeover): the main desk's "Take over" button opens the Mini App
// at /takeover/<id> on the public host. Telegram allows Mini App buttons in a private chat only,
// whose id is the owner's user id, and wants an https URL. TELNYX_TAKEOVER_SIP_DOMAIN is where
// a SIP call is referred to (CallManager refuses every takeover without it).
const takeoverBase = env.PUBLIC_WS_BASE.replace(/^ws/, "http");
const takeover =
  env.TELEGRAM_BOT_TOKEN && env.TELNYX_TAKEOVER_SIP_DOMAIN && telegram?.isPrivate && takeoverBase.startsWith("https://")
    ? { botToken: env.TELEGRAM_BOT_TOKEN, ownerUserId: Number(env.TELEGRAM_CHAT_ID) }
    : undefined;
if (telegram && !takeover) log.info("call takeover off: it needs TELNYX_TAKEOVER_SIP_DOMAIN, TELEGRAM_CHAT_ID to be a private chat and PUBLIC_WS_BASE to be wss://");
const callLink = env.ADMIN_HOST ? (id: string) => `https://${env.ADMIN_HOST}/calls/${encodeURIComponent(id)}` : undefined;

const repo = new SqliteRepo(openSqlite(join(env.DATA_DIR, "callsitter.db")));
// The public site's page analytics are kept for analytics.yaml retention_days.
const prunePageEvents = () => {
  const days = config.get().analytics.retention_days;
  repo
    .prunePageEvents(Date.now() - days * 24 * 60 * 60 * 1000)
    .then((n) => n && logger("analytics").info(`deleted ${n} page events older than ${days} days`))
    .catch((err) => logger("analytics").warn("pruning page events failed", { err }));
};
prunePageEvents();
setInterval(prunePageEvents, 24 * 60 * 60 * 1000);
const blobs = new FsBlobStore(env.DATA_DIR);
const bus = new MemoryEventBus();
const persistence = attachPersistence(bus, repo);
// Status messages and steering (telegram.yaml), one desk per chat. `manager` is only read once a
// message arrives.
const isPublic = (m: CallMeta) => m.channel === "public";
const deskFor = (chat: TelegramBot, cfg: () => AppConfig, accepts?: (m: CallMeta) => boolean, takeoverUrl?: (callId: string) => string) =>
  new OwnerDesk({
    bus,
    chat,
    config: cfg,
    clock: { now: () => Date.now() },
    callLink,
    canSteer: chat.canListen,
    ...(accepts ? { accepts } : {}),
    ...(takeoverUrl ? { takeoverUrl } : {}),
    steer: (callId, text, as) => manager.get(callId)?.steerFromOwner(text, as) ?? { ok: false, reason: "the call isn't connected yet" },
    enterStage: (callId, stage, label) =>
      manager.get(callId)?.stageFromOwner(stage, label) ?? { ok: false, reason: "the call isn't connected yet" },
    hangUp: (callId) => manager.get(callId)?.hangUpFromOwner() ?? { ok: false, reason: "the call isn't connected yet" },
    extend: (callId, minutes) => manager.get(callId)?.extendFromOwner(minutes) ?? { ok: false, reason: "the call isn't connected yet" },
  });
const mainDesk = telegram
  ? deskFor(
      telegram,
      () => config.get(),
      publicTelegram ? (m) => !isPublic(m) : undefined,
      takeover ? (callId) => `${takeoverBase}/takeover/${encodeURIComponent(callId)}` : undefined,
    )
  : undefined;
const publicDesk = telegram && publicTelegram ? deskFor(publicTelegram, () => publicChatConfig(config.get()), isPublic) : undefined;

const telnyx = new TelnyxApi({ apiKey: env.TELNYX_API_KEY });

const browserCalls = new BrowserCalls();

const voice = new OpenAiLiveAgent({ apiKey: env.OPENAI_API_KEY });
// Record the greeting in the agent's voice now (and again when the voice or greeting changes),
// so calls can say hello the moment they connect. Calls before it's ready ask Live to greet.
const greetings = new GreetingCache({ voice, blobs, config: () => config.get() });
void greetings.refresh();
config.onChange(() => void greetings.refresh());

// OpenAI SIP (README → OpenAI SIP): on when the project id and webhook secret are set.
const sip =
  env.OPENAI_PROJECT_ID && env.OPENAI_WEBHOOK_SECRET
    ? new OpenAiSip({ apiKey: env.OPENAI_API_KEY, webhookSecret: env.OPENAI_WEBHOOK_SECRET })
    : undefined;
const browserSip: BrowserSipDeps | undefined =
  sip && env.OPENAI_PROJECT_ID && env.TELNYX_SIP_CREDENTIAL_ID && env.TELNYX_SIP_CONNECTION_ID
    ? {
        calls: new BrowserSipCalls(),
        connectionId: env.TELNYX_SIP_CONNECTION_ID,
        projectId: env.OPENAI_PROJECT_ID,
        region: () => config.get().connection.sip.region,
        loginToken: () => telnyx.webrtcToken(env.TELNYX_SIP_CREDENTIAL_ID!),
      }
    : undefined;
log.info(`OpenAI SIP ${sip ? "on (/openai/webhook)" : "off"}; browser SIP test ${browserSip ? "on" : "off"}`);

const manager = new CallManager({
  config: () => config.get(),
  takeoverSipDomain: env.TELNYX_TAKEOVER_SIP_DOMAIN,
  voice,
  greetings,
  classifier: new JevClassifier({ apiKey: env.TYPESAFE_API_KEY }),
  agent: new LunaAgent({ apiKey: env.OPENAI_API_KEY, config: () => config.get().luna }),
  bus,
  ownerStatus: mainDesk ? () => mainDesk.showsStatus : undefined,
  telephony: routeTelephony(telnyx, browserCalls, sip),
  clock: { now: () => Date.now() },
  repo,
  blobs,
  recordings: new FsRecordingStore(env.DATA_DIR),
  compressor: new LameCompressor(env.DATA_DIR),
});

const app = createApp({
  browserCalls,
  verifier: new TelnyxVerifier(env.TELNYX_PUBLIC_KEY),
  telnyx,
  manager,
  repo,
  blobs,
  bus,
  config,
  publicWsBase: env.PUBLIC_WS_BASE,
  adminAuth: adminAuthFrom(env),
  mediaSecret: env.MEDIA_TOKEN_SECRET,
  upgradeWebSocket,
  openAiSip: sip ? { sip } : undefined,
  debugLog,
  browserSip,
  publicPage: {
    host: publicHostOf(env),
    config: () => config.get(),
    webrtc: new OpenAiWebRtc({ apiKey: env.OPENAI_API_KEY }),
    referee: new JevReferee({ apiKey: env.TYPESAFE_API_KEY }),
    demoMedia,
  },
  clientAssets: await clientAssets({ rebuild: process.env.NODE_ENV !== "production" }),
  takeover: takeover && {
    ownerUserId: takeover.ownerUserId,
    verifyInitData: (initData) => verifyInitData(initData, takeover.botToken, config.get().telegram.takeover.init_data_max_age_s),
  },
});

// Close calls left open by a previous run (and keep the recordings they were writing), then keep
// sweeping for calls whose media never connected.
await manager.reapOrphans(0, "server restarted");
await manager.recoverRecordings().catch((err) => logger("recording").error("recovering recordings failed", { err }));
// In the background, one at a time: WAVs a shutdown kept from being compressed (and older ones).
void manager.compressLeftovers().catch((err) => logger("recording").error("compressing leftover recordings failed", { err }));
setInterval(() => void manager.reapOrphans(60_000, "no media connected within 60 s").catch((err) => logger("calls").error("reaping orphans failed", { err })), 30_000);

const listening = new AbortController();
// One poll loop for the token, handing each chat's updates to its desk.
const route = (chatId: string | undefined, chat: TelegramBot | undefined, d: OwnerDesk | undefined) =>
  chatId && chat?.canListen && d ? [{ chatId, message: (m: OwnerMessage) => d.onMessage(m), button: (b: OwnerButtonPress) => d.onButton(b) }] : [];
const routes = [...route(env.TELEGRAM_CHAT_ID, telegram, mainDesk), ...route(env.TELEGRAM_PUBLIC_CHAT_ID, publicTelegram, publicDesk)];
if (telegram && routes.length) void telegram.listen(routes, listening.signal);

const server = Bun.serve({ port: env.PORT, hostname: env.BIND_HOST, fetch: app.fetch, websocket });
// Always loopback, whatever BIND_HOST is: in the container only `docker compose exec` reaches it.
const control = Bun.serve({ port: env.CONTROL_PORT, hostname: "127.0.0.1", fetch: controlRoutes(manager).fetch });
const adminAt = env.ADMIN_AUTH === "access" ? `https://${env.ADMIN_HOST}/ (Cloudflare Access)` : `http://${server.hostname}:${server.port}/`;
log.info(`listening on http://${server.hostname}:${server.port}; admin UI at ${adminAt}`);

let shuttingDown = false;
const shutdown = async (sig: string) => {
  if (shuttingDown) {
    logger("shutdown").info(`${sig} again: exiting without waiting for calls to wrap up`);
    process.exit(1);
  }
  shuttingDown = true;
  logger("shutdown").info(`${sig}: hanging up calls and waiting for their wrap-up (${sig} again to force)`);
  // Hangs up live calls and waits for Luna, summaries and recordings, then for them to be stored.
  await manager.stopAll("server shutting down");
  listening.abort();
  await Promise.all([mainDesk?.flush(), publicDesk?.flush()]);
  await persistence.flush();
  server.stop();
  control.stop();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
