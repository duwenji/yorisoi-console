package console.validator

import io.github.duwenji.yorisoi.core.agent.AgentTools
import io.github.duwenji.yorisoi.core.agent.PreparerModel
import io.github.duwenji.yorisoi.core.agent.Reply
import io.github.duwenji.yorisoi.core.agent.ToolUse
import io.github.duwenji.yorisoi.core.agent.Turn
import io.github.duwenji.yorisoi.core.format.StationCheck
import io.github.duwenji.yorisoi.core.format.StationFiles
import io.github.duwenji.yorisoi.core.format.StationOrigin
import io.github.duwenji.yorisoi.core.format.StationPackage
import io.github.duwenji.yorisoi.core.format.StationValidator
import io.github.duwenji.yorisoi.core.web.ExclusionList
import io.github.duwenji.yorisoi.core.web.Ledger
import io.github.duwenji.yorisoi.core.web.Source
import io.github.duwenji.yorisoi.core.web.SourceKind
import io.github.duwenji.yorisoi.core.web.SourceRead
import io.github.duwenji.yorisoi.kit.calendar.SeasonObsFile
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.time.LocalDate

/** The preparer's samples for the review (DES-016, platform AGENT A-54・AC-12). */
class AgentSamplesTest {
    @get:Rule val tmp = TemporaryFolder()
    private lateinit var server: MockWebServer
    private val day = LocalDate.of(2026, 11, 23)
    private val pagesRead = mutableListOf<String>()

    @Before
    fun setUp() {
        server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                pagesRead += request.path ?: ""
                return when (request.path) {
                    "/robots.txt" -> MockResponse().setResponseCode(404)
                    "/news/" -> MockResponse().setHeader("Content-Type", "text/html")
                        .setBody("""<html><title>お知らせ</title><main><a href="/news/1.html">越前水仙の出荷</a></main></html>""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
    }

    @After
    fun tearDown() = server.shutdown()

    private class MemoryFiles(val files: Map<String, ByteArray>) : StationFiles {
        override fun list() = files.keys.toList()
        override fun read(path: String) = files[path]
    }

    private fun pkg(agent: String?, activities: String = "\"walk\", \"travel\""): StationPackage {
        val json = """
            {
              "format": 1, "id": "fukui-seasons", "version": 2, "name": "福井の季節", "summary": "福井の暦と暮らしを話します", "lang": "ja",
              "activities": [$activities], "greeting": "出かけましょう。",
              "talk": { "level": "normal", "events": { "spot": true, "revisit": true, "milestone": true, "rest": true, "start": true, "finish": true } },
              "spots": { "prefer": [], "skip": [] }, "guide": { "length": "normal" }, "mood": { "tone": true, "sound": "auto" }
              ${agent?.let { ", \"agent\": $it" } ?: ""}
            }
        """.trimIndent()
        val r = StationValidator.check(MemoryFiles(mapOf("channel.json" to json.toByteArray())), StationOrigin.BUILT_IN)
        return (r as? StationCheck.Ok)?.station ?: error("$r")
    }

    private val data = object : SampleData {
        override fun placeName(code: String) = if (code == "182010") "福井県福井市" else null
        override fun ledger(prefecture: String) = if (prefecture != "18") null else Ledger(1, "18", listOf(
            Source("fukui-city", "福井県福井市", SourceKind.MUNICIPALITY, "182010", listOf(SourceRead(server.url("/news/").toString(), feed = false, title = "お知らせ")), setOf("livelihood", "events")),
        ))
        override fun exclusion() = ExclusionList.parse("""{"version":1,"entries":[]}""")
        override fun seasonObs(season: Int) = if (season != 2027) null else SeasonObsFile.parse(
            """{"season":"2027","attribution":"気象庁","observations":[{"kind":"first-snow","date":"2026-11-22","place":"福井地方気象台","prefecture":"18","fromNormal":-11,"fromLastYear":-11}]}""",
        )
    }

    /** Reads the source's list once, then hands in a thread of the day's calendar and the first snow. */
    private val model = PreparerModel { _, turns, offered, _ ->
        val input = (turns.first() as Turn.Input).text
        if (turns.size == 1 && offered.any { it.name == "read_page" }) {
            Reply(listOf(ToolUse("u1", "read_page", JSONObject("""{"ids":["P1"]}"""))), "ignored words")
        } else {
            val calendar = Regex("""(R\d+) 今日 11月23日は勤労感謝の日""").find(input)!!.groupValues[1]
            val snow = Regex("""(R\d+) 福井地方気象台で""").find(input)!!.groupValues[1]
            Reply(listOf(ToolUse("s", AgentTools.SUBMIT, JSONObject(
                """{"threads":[{"path":"calendar>season","steps":[{"topic":"今日の暦","refs":["$calendar"],"bridge":""},{"topic":"初雪","refs":["$snow"],"bridge":"そういえば"}]}]}""",
            ))), "")
        }
    }

    private fun samples() = AgentSamples(data, SampleModels("qwen3-235b", "kimi-k2-5", model, { _, _ -> "- [1] なし" }), tmp.newFolder())

    private val plan = """{ "mode": "plan", "scenes": ["calendar", "season", "livelihood"], "paths": ["calendar>season"] }"""

    @Test
    fun `each activity's app prepares on each sample place, and each step becomes a speaker's sample`() = runBlocking {
        val out = samples().run(pkg(plan), day, listOf(SamplePlace("182010", "都市"), SamplePlace("999999", "いなか")))
        assertEquals("2026-11-23", out.getString("date"))
        assertEquals("qwen3-235b", out.getJSONObject("models").getString("agent"))
        val places = out.getJSONArray("places").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }
        assertEquals(listOf("walk" to "182010", "walk" to "999999", "travel" to "182010", "travel" to "999999"), places.map { it.getString("activity") to it.getString("code") })

        val city = places[0]
        assertEquals("ready", city.getString("outcome"))
        assertEquals("福井県福井市", city.getString("name"))
        val steps = city.getJSONArray("threads").getJSONObject(0).getJSONArray("steps")
        assertEquals("calendar>season", city.getJSONArray("threads").getJSONObject(0).getString("path"))
        assertEquals("気象庁", steps.getJSONObject(1).getJSONArray("facts").getJSONObject(0).getString("source"))
        assertEquals("the preparer's record: its calls and the tools", 2, city.getJSONObject("record").getInt("calls"))
        assertTrue(city.getJSONObject("record").getJSONArray("toolCalls").toString().contains("read_page"))
        assertEquals("the ledger's row for the place", "福井県福井市", city.getJSONArray("sources").getJSONObject(0).getString("name"))
        assertTrue("the page was read the apps' way", "/robots.txt" in pagesRead && "/news/" in pagesRead)

        assertEquals("none", places[1].getString("outcome")); assertEquals("no_municipality", places[1].getString("reason"))

        val scenarios = out.getJSONObject("samplePrompts").getJSONArray("scenarios").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }
        assertEquals(listOf("agent-walk-182010-t1-1", "agent-walk-182010-t1-2", "agent-travel-182010-t1-1", "agent-travel-182010-t1-2"), scenarios.map { it.getString("id") })
        assertTrue(scenarios[1].getString("label").startsWith("準備役の筋 1（都市・福井県福井市）"))
        assertTrue(scenarios[1].getString("user").contains("福井地方気象台で 昨日 11月22日に初雪を観測"))
        assertTrue(scenarios[1].getString("user").contains("（出どころ: 気象庁）"))
        assertTrue(scenarios[3].getString("label").startsWith("準備役の筋 1（都市・福井県福井市）"))
    }

    @Test
    fun `a channel that doesn't plan, or plans no thread, isn't prepared`() = runBlocking {
        val off = samples().run(pkg(null, "\"walk\""), day, listOf(SamplePlace("182010", "都市")))
        assertEquals("not_prepared", off.getJSONArray("places").getJSONObject(0).getString("reason"))
        val spotOnly = samples().run(pkg("""{ "mode": "plan", "scenes": ["spot"] }""", "\"walk\""), day, listOf(SamplePlace("182010", "都市")))
        assertEquals("no_thread_scenes", spotOnly.getJSONArray("places").getJSONObject(0).getString("reason"))
        assertEquals(JSONArray().toString(), spotOnly.getJSONObject("samplePrompts").getJSONArray("scenarios").toString())
    }

    @Test
    fun `the tools' Bedrock request is the relay's - the tools as toolConfig, and a tool to use on the last turn`() {
        val tools = listOf(AgentTools.load().submit)
        val last = BedrockModels.agentRequest("qwen.qwen3-235b-a22b-2507-v1:0", "sys", listOf(Turn.Input("in")), tools, mustUse = true)
        assertTrue(last.toolConfig().toolChoice().any() != null)
        val claude = BedrockModels.agentRequest("jp.anthropic.claude-haiku-4-5-20251001-v1:0", "sys", listOf(Turn.Input("in")), tools, mustUse = true)
        assertEquals(tools.single().name, claude.toolConfig().toolChoice().tool().name())
        assertEquals(null, BedrockModels.agentRequest("deepseek.v3.2", "sys", listOf(Turn.Input("in")), tools, mustUse = false).toolConfig().toolChoice())
        assertEquals(BedrockModels.MAX_AGENT_OUTPUT_TOKENS, last.inferenceConfig().maxTokens())
        val doc = BedrockModels.document(JSONObject("""{"ids":["P1"],"n":2,"x":1.5,"ok":true}"""))
        assertEquals("""{"ids":["P1"],"n":2,"x":1.5,"ok":true}""".length, (BedrockModels.json(doc) as JSONObject).toString().length)
    }

    @Test
    fun `the tiles' files are read gzipped or not, and a place's name from the points' table`() {
        val csv = "code,name,lat,lon\n182010,福井県福井市,36.04,136.16\n182079,福井県鯖江市,35.95,136.18\n"
        assertEquals("福井県鯖江市", TilesData.placeIn(csv, "182079"))
        assertEquals(null, TilesData.placeIn(csv, "183822"))
        val gz = java.io.ByteArrayOutputStream().also { o -> java.util.zip.GZIPOutputStream(o).use { it.write("中身".toByteArray()) } }.toByteArray()
        assertEquals("中身", String(TilesData.gunzipped(gz)))
        assertEquals("中身", String(TilesData.gunzipped("中身".toByteArray())))
    }
}
