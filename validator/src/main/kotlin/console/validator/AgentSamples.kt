package console.validator

import io.github.duwenji.yorisoi.core.agent.AgentTools
import io.github.duwenji.yorisoi.core.agent.PreparerModel
import io.github.duwenji.yorisoi.core.agent.ResultBook
import io.github.duwenji.yorisoi.core.agent.TalkThread
import io.github.duwenji.yorisoi.core.format.Activity
import io.github.duwenji.yorisoi.core.format.Slot
import io.github.duwenji.yorisoi.core.format.StationPackage
import io.github.duwenji.yorisoi.core.web.ExclusionList
import io.github.duwenji.yorisoi.core.web.Ledger
import io.github.duwenji.yorisoi.core.web.ReadPolicy
import io.github.duwenji.yorisoi.kit.agent.DayCount
import io.github.duwenji.yorisoi.kit.agent.PrepInputText
import io.github.duwenji.yorisoi.kit.agent.PrepKey
import io.github.duwenji.yorisoi.kit.agent.PrepOutcome
import io.github.duwenji.yorisoi.kit.agent.PrepRecord
import io.github.duwenji.yorisoi.kit.agent.Preparer
import io.github.duwenji.yorisoi.kit.agent.ThreadStore
import io.github.duwenji.yorisoi.kit.agent.Trigger
import io.github.duwenji.yorisoi.kit.agent.tools.PrepInput
import io.github.duwenji.yorisoi.kit.agent.tools.ResearchPolicy
import io.github.duwenji.yorisoi.kit.agent.tools.StandardTools
import io.github.duwenji.yorisoi.kit.calendar.Koyomi
import io.github.duwenji.yorisoi.kit.calendar.SeasonObsFile
import io.github.duwenji.yorisoi.kit.channel.Station
import io.github.duwenji.yorisoi.kit.web.FileStore
import io.github.duwenji.yorisoi.kit.web.HintCache
import io.github.duwenji.yorisoi.kit.web.PageFetcher
import io.github.duwenji.yorisoi.kit.web.WebHttp
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.LocalDate
import io.github.duwenji.yorisoi.cycleguide.prompt.BuiltInChannels as CycleChannels
import io.github.duwenji.yorisoi.cycleguide.prompt.Prompts as CyclePrompts
import io.github.duwenji.yorisoi.cycleguide.prompt.ReviewSamples as CycleSamples
import io.github.duwenji.yorisoi.core.walk.prompts.WalkPrompts
import io.github.duwenji.yorisoi.sanpoguide.prompt.BuiltInChannels as WalkChannels
import io.github.duwenji.yorisoi.sanpoguide.prompt.Prompts as SanpoPrompts
import io.github.duwenji.yorisoi.sanpoguide.prompt.ReviewSamples as WalkSamples
import io.github.duwenji.yorisoi.tabiguide.prompt.BuiltInChannels as TabiChannels
import io.github.duwenji.yorisoi.tabiguide.prompt.Prompts as TabiPrompts
import io.github.duwenji.yorisoi.tabiguide.prompt.ReviewSamples as TabiSamples

/** A sample place (DES-016 G-3): a municipality's code and what it stands for (都市・郊外・いなか). */
data class SamplePlace(val code: String, val label: String)

/** The operator's delivered files the samples read (G-5), as the apps get them from the tiles' CDN. */
interface SampleData {
    /** The municipality's name, as the points' table has it (「福井県福井市」), or null when it isn't there. */
    fun placeName(code: String): String?
    fun ledger(prefecture: String): Ledger?
    fun exclusion(): ExclusionList?
    fun seasonObs(season: Int): SeasonObsFile?
}

/** The models of the samples, by the relay's ids (G-6). */
data class SampleModels(val agentId: String, val hintsId: String, val preparer: PreparerModel, val hints: suspend (String, String) -> String)

/**
 * The preparer's samples for a channel (DES-016, platform AGENT A-54): its preparer run with each activity's
 * representative app's instructions on the sample places and the review's day, the same parts and narrowing as the
 * app (kit-agent, kit-agent-tools' ResearchPolicy and StandardTools), and each thread's steps as the speaker's sample
 * prompts (the prompt pack's ReviewSamples.researched). Nothing it reads or makes is kept but in the result.
 */
class AgentSamples(
    private val data: SampleData,
    private val models: SampleModels,
    private val workDir: File,
    private val http: WebHttp = WebHttp(USER_AGENT),
) {
    suspend fun run(pkg: StationPackage, date: LocalDate, places: List<SamplePlace>): JSONObject {
        val fetcher = PageFetcher(http, FileStore(File(workDir, "pages"), 50_000_000))
        val hints = HintCache(FileStore(File(workDir, "hints"), 5_000_000))
        val koyomi = Koyomi().on(date)
        val runs = JSONArray()
        val scenarios = JSONArray()
        for (app in apps(pkg)) {
            for (place in places) {
                val one = runPlace(app, pkg, date, place, koyomi, fetcher, hints)
                runs.put(one.json)
                one.threads.forEachIndexed { i, thread ->
                    val id = "agent-${app.id}-${place.code}-t${i + 1}"
                    val label = "準備役の筋 ${i + 1}（${place.label}・${one.name ?: place.code}）"
                    for (s in app.samples(pkg, thread, date, id, label)) {
                        scenarios.put(JSONObject().put("id", s[0]).put("label", s[1]).put("system", s[2]).put("user", s[3]))
                    }
                }
            }
        }
        return JSONObject()
            .put("generatedBy", MachineReview.VALIDATOR)
            .put("date", date.toString())
            .put("models", JSONObject().put("agent", models.agentId).put("hints", models.hintsId))
            .put("places", runs)
            .put("samplePrompts", JSONObject().put("generatedBy", MachineReview.VALIDATOR).put("scenarios", scenarios))
    }

    private class PlaceRun(val json: JSONObject, val name: String?, val threads: List<TalkThread>)

    private suspend fun runPlace(
        app: App, pkg: StationPackage, date: LocalDate, place: SamplePlace, koyomi: List<io.github.duwenji.yorisoi.kit.calendar.KoyomiFact>,
        fetcher: PageFetcher, hints: HintCache,
    ): PlaceRun {
        val out = JSONObject().put("activity", app.id).put("code", place.code).put("label", place.label)
        val name = data.placeName(place.code)?.also { out.put("name", it) }
        fun none(why: String) = PlaceRun(out.put("outcome", "none").put("reason", why), name, emptyList())
        if (name == null) return none("no_municipality")
        val station = Station(pkg, app.standard, "review:${pkg.manifest.id}@${pkg.manifest.version}")
        // The user's settings as they come: research and the web on (G-4).
        val policy = ResearchPolicy.of(station, researchOn = true, webOn = true) ?: return none("not_prepared")
        if (policy.scenes.isEmpty()) return none("no_thread_scenes")
        val prefecture = place.code.take(2)
        val ledgers = listOfNotNull(data.ledger(prefecture), data.ledger("00"))
        val season = if (date.monthValue >= 8) date.year + 1 else date.year
        val input = PrepInput(
            date = date,
            prefecture = prefecture,
            koyomi = koyomi,
            seasonObs = if ("season" in policy.scenes || "calendar" in policy.scenes) data.seasonObs(season) else null,
            sources = policy.sources(station, ledgers, place.code),
        )
        var record: PrepRecord? = null
        // A preparer of its own for each place: the walk's and the day's counts start from none (A-33).
        val preparer = Preparer(AgentTools.load(), { models.preparer }, ThreadStore(File(workDir, "threads-${app.id}-${place.code}")), { DAILY_LIMIT }, DayCount.inMemory { date }, onRecord = { record = it })
        val tools = StandardTools(input, policy.policy, ReadPolicy(data.exclusion()?.plus(policy.skip)), fetcher, hints, { system, user ->
            if (!preparer.takeHintCall()) throw IllegalStateException("The hint maker's calls are used up")
            models.hints(system, user)
        }, place = name)
        val book = ResultBook()
        val prefetched = tools.prefetch(book)
        val text = PrepInputText.build(
            date, TIME_OF_DAY, name, app.situation, emptyList(), station.name, station.slot(Slot.COMPANION_TOPICS),
            policy.scenes, policy.paths, policy.topics, tools.sourceList(), prefetched,
        )
        val outcome = preparer.prepare(Trigger.STARTED, PrepKey(pkg.manifest.id, pkg.manifest.version, place.code, date), app.system, text, book, policy.scenes, tools)
        out.put("sources", JSONArray(input.sources.map { s -> JSONObject().put("name", s.name).put("kind", s.kind.id).put("urls", JSONArray(s.reads.map { it.url })) }))
        record?.let { r ->
            out.put("record", JSONObject().put("calls", r.calls).put("toolCalls", JSONArray(r.toolCalls)).put("refused", JSONArray(r.refused))
                .put("dropped", JSONArray(r.dropped)).put("budgetCuts", r.budgetCuts).put("outcome", r.outcome).put("ms", r.ms))
        }
        val threads = (outcome as? PrepOutcome.Ready)?.kept?.threads.orEmpty()
        if (threads.isEmpty()) return none((outcome as? PrepOutcome.None)?.why?.name?.lowercase() ?: "nothing")
        out.put("outcome", "ready").put("threads", JSONArray(threads.map(::threadJson)))
        return PlaceRun(out, name, threads)
    }

    private fun threadJson(t: TalkThread) = JSONObject()
        .put("path", t.path.joinToString(">"))
        .put("steps", JSONArray(t.steps.map { s ->
            JSONObject().put("scene", s.scene).put("topic", s.topic).put("bridge", s.bridge)
                .put("facts", JSONArray(s.results.map { r ->
                    JSONObject().put("text", r.text).put("tool", r.tool).put("role", r.role.name.lowercase()).apply {
                        r.origin?.let { o -> put("source", o.name); put("kind", o.kind); o.title?.let { put("title", it) }; o.url?.let { put("url", it) }; o.date?.let { put("date", it) } }
                    }
                }))
        }))

    /** Each activity's representative app (platform ECOSYSTEM E-26): its built-in standard, instructions and samples. */
    private class App(
        val id: String,
        val standard: StationPackage,
        val system: String,
        val situation: String,
        val samples: (StationPackage, TalkThread, LocalDate, String, String) -> List<List<String>>,
    )

    private fun apps(pkg: StationPackage): List<App> = buildList {
        val activities = pkg.manifest.activities
        if (Activity.WALK in activities) {
            add(App("walk", WalkChannels.standard(), SanpoPrompts.fromResources().render(WalkPrompts.Agent.SYSTEM), "散歩の途中（歩き始めて0分、0m）") { p, t, d, id, label ->
                WalkSamples.researched(p, t, d, id, label).map { listOf(it.id, it.label, it.system, it.user) }
            })
        }
        if (Activity.CYCLE in activities) {
            add(App("cycle", CycleChannels.standard(), CyclePrompts.fromResources().render(CyclePrompts.Agent.SYSTEM), "自転車で走行中（走り始めて0分、0m）") { p, t, d, id, label ->
                CycleSamples.researched(p, t, d, id, label).map { listOf(it.id, it.label, it.system, it.user) }
            })
        }
        if (Activity.TRAVEL in activities) {
            add(App("travel", TabiChannels.standard(), TabiPrompts.fromResources().render(WalkPrompts.Agent.SYSTEM), "旅先を散策中（歩き始めて0分、0m）") { p, t, d, id, label ->
                TabiSamples.researched(p, t, d, id, label).map { listOf(it.id, it.label, it.system, it.user) }
            })
        }
    }

    companion object {
        /** How the review's page reads say who they are (G-7). */
        const val USER_AGENT = "YorisoiConsole-review/1.0"
        /** The relay's day for one user (API-AI-RELAY): a fifth of it is the preparer's (A-33). */
        const val DAILY_LIMIT = 100
        const val TIME_OF_DAY = "昼"
    }
}
