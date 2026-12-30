package console.validator

import io.github.duwenji.yorisoi.core.format.AccountIds
import io.github.duwenji.yorisoi.core.web.ExclusionList
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.Signature
import java.util.Base64
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class MachineReviewTest {
    private val keys = KeyPairGenerator.getInstance("Ed25519").generateKeyPair()
    private val publicKey = keys.public.encoded.takeLast(32).toByteArray()
    private val account = AccountIds.of(publicKey)

    private fun b64(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    private fun hex(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun manifest(id: String = "kamakura-history", version: Int = 3, publisher: String = account) = JSONObject(
        """
        {
          "format": 1, "id": "$id", "version": $version, "publisher": "$publisher",
          "name": "鎌倉歴史散歩", "summary": "鎌倉の寺社と武士の歴史を、語り部の口調で", "lang": "ja",
          "activities": ["walk"],
          "greeting": "ここからは、鎌倉の歴史をたどりながら歩きましょう。",
          "talk": { "level": "normal",
                    "events": { "spot": true, "revisit": true, "milestone": true, "rest": false, "start": true, "finish": true } },
          "spots": { "prefer": ["temple", "shrine", "historic"], "skip": ["artwork"] },
          "guide": { "length": "long" },
          "mood": { "tone": true, "sound": "temple" }
        }
        """.trimIndent(),
    )

    /** A package signed the way the console's publisher screen signs it. */
    private fun pkg(manifest: JSONObject = manifest(), tamper: Boolean = false): ByteArray {
        val files = linkedMapOf(
            "channel.json" to manifest.toString().toByteArray(),
            "prompts/guide/focus.md" to "- 由来と、関わった人物を中心に話す\n".toByteArray(),
        )
        val payload = JSONObject()
            .put("type", "channel-package").put("channel", manifest.getString("id")).put("version", manifest.getInt("version"))
            .put("publisher", account).put("files", JSONObject(files.mapValues { hex(it.value) }))
            .toString().toByteArray()
        val sig = Signature.getInstance("Ed25519").run { initSign(keys.private); update(payload); sign() }
        files["signature.json"] = JSONObject().put("payload", b64(payload)).put("publisherKey", b64(publicKey)).put("sig", b64(sig)).toString().toByteArray()
        if (tamper) files["prompts/guide/focus.md"] = "- 書き換えた指示\n".toByteArray()
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zip -> files.forEach { (name, bytes) -> zip.putNextEntry(ZipEntry(name)); zip.write(bytes); zip.closeEntry() } }
        return out.toByteArray()
    }

    private fun png(width: Int = 256, height: Int = 256, size: Int = 64): ByteArray {
        val bytes = ByteArray(maxOf(size, 33))
        byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a).copyInto(bytes)
        "IHDR".toByteArray().copyInto(bytes, 12)
        for ((at, v) in listOf(16 to width, 20 to height)) for (i in 0..3) bytes[at + i] = (v shr (24 - 8 * i)).toByte()
        return bytes
    }

    private val upload = Upload("kamakura-history", "01J0000000000000000000000A", account, latestApprovedVersion = 2)

    private fun codes(outcome: Outcome): List<String> {
        assertTrue("expected a failure, got $outcome", outcome is Outcome.Failed)
        return (outcome as Outcome.Failed).findings.map { it.code }
    }

    @Test
    fun `the validator's name gives the versions it is built with, so a sample says what rendered it`() {
        val text = java.io.File("build.gradle.kts").readText()
        val build = text.replace("\$yorisoi", Regex("""val yorisoi = "([\d.]+)"""").find(text)!!.groupValues[1])
        val used = Regex(""""io\.github\.duwenji\.yorisoi(?:\.(\w+))?:(core-format|prompts):([\d.]+)"""").findAll(build)
            .map { m -> (if (m.groupValues[2] == "prompts") "${m.groupValues[1]} prompts" else m.groupValues[2]) + " " + m.groupValues[3] }
            .toList()
        assertEquals(4, used.size)
        assertEquals(used.joinToString(", "), MachineReview.VALIDATOR)
    }

    @Test
    fun `a signed package by the publisher, newer than the approved one, passes with its samples`() {
        val outcome = MachineReview.review(upload, pkg(), png())
        assertTrue("$outcome", outcome is Outcome.Passed)
        outcome as Outcome.Passed
        assertEquals(3, outcome.version)
        val samples = JSONObject(outcome.samplePrompts)
        assertEquals(MachineReview.VALIDATOR, samples.getString("generatedBy"))
        // The review policy's scenes (2.7), as the app would render them; this channel doesn't talk on rest.
        val ids = (0 until samples.getJSONArray("scenarios").length()).map { samples.getJSONArray("scenarios").getJSONObject(it).getString("id") }
        // SanpoGuide's scenes, with one of each way the calendar is told (platform REQ-KOYOMI F-19) and a spot
        // whose facts are Wikidata's only (platform REQ-WIKIDATA F-18), a local event in chat and ahead (prompts 4.9.0, platform REQ-LOCAL-EVENTS F-33),
        // and chats made three at a time (prompts 4.10.0, platform REQ-NEARBY-TALK D-22・F-36), a spot with 参考の文章
        // and a legend and a chat on the town (prompts 5.3.0, platform REQ-RICH-TALK X-7), and each narrator style
        // the channel allows (platform REQ-NARRATOR-STYLE F-14: all three here, on the events it talks on).
        assertEquals(37, ids.size)
        assertTrue("chat-batch" in ids)
        assertTrue("guide-refs" in ids && "chat-place" in ids)
        assertEquals(13, ids.count { it.startsWith("style-") })
        assertTrue("style-humor-guide-memorial" in ids)
        assertTrue("guide-wikidata" in ids)
        assertEquals(listOf("local-event-point", "local-event-area", "local-event-preview"), ids.filter { it.startsWith("local-event-") })
        assertEquals(listOf("calendar-sekki", "calendar-rokuyou", "calendar-kinenbi", "calendar-regional", "calendar-lunar"), ids.filter { it.startsWith("calendar-") })
        assertTrue("rest" !in ids)
        assertTrue(samples.getJSONArray("scenarios").getJSONObject(0).getString("system").contains("守ること"))
    }

    @Test
    fun `the package must be for this channel, by this publisher, and newer`() {
        assertEquals(listOf("id_mismatch"), codes(MachineReview.review(upload, pkg(manifest(id = "other-channel")), png())))
        assertEquals(listOf("publisher_mismatch"), codes(MachineReview.review(upload.copy(accountId = "sg1" + "b".repeat(32)), pkg(), png())))
        assertEquals(listOf("version_not_newer"), codes(MachineReview.review(upload.copy(latestApprovedVersion = 3), pkg(), png())))
        assertTrue(MachineReview.review(upload.copy(latestApprovedVersion = null), pkg(), png()) is Outcome.Passed)
    }

    @Test
    fun `core-format's own checks come through with their codes`() {
        assertEquals(listOf("bad_signature"), codes(MachineReview.review(upload, pkg(tamper = true), png())))
        assertEquals(listOf("bad_archive"), codes(MachineReview.review(upload, "not a zip".toByteArray(), png())))
        val failed = MachineReview.review(upload, pkg(manifest().put("talk", JSONObject().put("level", "loud"))), png())
        assertTrue(codes(failed).single() in listOf("bad_value", "bad_manifest", "bad_signature"))
    }

    @Test
    fun `the icon must be a small PNG, and both problems are reported`() {
        assertEquals(listOf("bad_icon"), codes(MachineReview.review(upload, pkg(), "GIF89a".toByteArray())))
        assertEquals(listOf("bad_icon"), codes(MachineReview.review(upload, pkg(), png(width = 512))))
        assertEquals(listOf("bad_icon"), codes(MachineReview.review(upload, pkg(), png(size = 100 * 1024 + 1))))
        assertEquals(listOf("bad_signature", "bad_icon"), codes(MachineReview.review(upload, pkg(tamper = true), png(height = 0))))
    }

    @Test
    fun `timestamps and ids match the console API's form`() {
        assertEquals("2026-10-04T03:00:00.000Z", Handler.iso(java.time.Instant.parse("2026-10-04T03:00:00Z")))
        assertTrue(Handler.ulid(java.time.Instant.now()).matches(Regex("[0-9A-HJKMNP-TV-Z]{26}")))
    }

    // ---- the ecosystem (DES-011) ----

    private fun forActivities(vararg activities: String) = manifest().apply {
        put("activities", org.json.JSONArray(activities.toList()))
        put("genres", org.json.JSONArray(listOf("history")))
        put("requires", JSONObject().put("features", org.json.JSONArray(listOf("slot:guide"))))
    }

    @Test
    fun `a package records what the list copies for the apps (N-3)`() {
        val outcome = MachineReview.review(upload, pkg(forActivities("walk", "cycle")), png()) as Outcome.Passed
        assertEquals(listOf("walk", "cycle"), outcome.listing.activities)
        assertEquals(listOf("history"), outcome.listing.genres)
        assertEquals(listOf("slot:guide"), outcome.listing.requires)
        assertTrue(JSONObject(outcome.samplePrompts).getJSONArray("scenarios").length() > 0)
    }

    @Test
    fun `values outside the ecosystem's lists are turned away (API-CHANNEL-PACKAGE V-24)`() {
        assertEquals(listOf("bad_value"), codes(MachineReview.review(upload, pkg(forActivities("drive")), png())))
        assertEquals(listOf("bad_manifest"), codes(MachineReview.review(upload, pkg(manifest().apply { remove("activities") }), png())))
        assertEquals(listOf("unsupported_format"), codes(MachineReview.review(upload, pkg(manifest().put("format", 2)), png())))
    }

    @Test
    fun `calendar kinds are core-format 2_33's - a kind both preferred and skipped is turned away (API-CHANNEL-PACKAGE V-28)`() {
        val both = manifest().put("calendar", JSONObject().put("prefer", JSONArray(listOf("kou"))).put("skip", JSONArray(listOf("kou"))))
        assertEquals(listOf("bad_value"), codes(MachineReview.review(upload, pkg(both), png())))
        val fine = manifest().put("calendar", JSONObject().put("prefer", JSONArray(listOf("kou"))).put("skip", JSONArray(listOf("rokuyou"))))
        val outcome = MachineReview.review(upload, pkg(fine), png())
        assertTrue("$outcome", outcome is Outcome.Passed)
    }

    private fun scenarioIds(outcome: Outcome): List<String> {
        val scenarios = JSONObject((outcome as Outcome.Passed).samplePrompts).getJSONArray("scenarios")
        return (0 until scenarios.length()).map { scenarios.getJSONObject(it).getString("id") }
    }

    @Test
    fun `each activity's representative app renders its samples, both for a channel of both (X-6, AC-23)`() {
        val walk = scenarioIds(MachineReview.review(upload, pkg(forActivities("walk")), png()))
        val cycle = scenarioIds(MachineReview.review(upload, pkg(forActivities("cycle")), png()))
        val both = scenarioIds(MachineReview.review(upload, pkg(forActivities("walk", "cycle")), png()))
        assertTrue(walk.isNotEmpty() && walk.none { it.startsWith("ride-") })
        assertTrue(cycle.isNotEmpty() && cycle.all { it.startsWith("ride-") })
        assertEquals(walk + cycle, both)
        val cycleOnly = JSONObject((MachineReview.review(upload, pkg(forActivities("cycle")), png()) as Outcome.Passed).samplePrompts)
        assertTrue(!cycleOnly.has("noRepresentativeApp"))
        assertTrue(cycleOnly.getJSONArray("scenarios").getJSONObject(0).getString("label").startsWith("自転車: "))
    }

    /** TabiGuide's pack for travel (REQ-TABIGUIDE AC-6), its scenes told apart from SanpoGuide's. */
    @Test
    fun `a travel channel gets TabiGuide's samples`() {
        val walk = scenarioIds(MachineReview.review(upload, pkg(forActivities("walk")), png()))
        val travel = JSONObject((MachineReview.review(upload, pkg(forActivities("travel")), png()) as Outcome.Passed).samplePrompts)
        val scenarios = travel.getJSONArray("scenarios")
        val ids = (0 until scenarios.length()).map { scenarios.getJSONObject(it).getString("id") }
        assertTrue(!travel.has("noRepresentativeApp"))
        assertEquals(walk.map { "travel-$it" }, ids)
        assertTrue(scenarios.getJSONObject(0).getString("label").startsWith("旅行: "))
        assertTrue(scenarios.getJSONObject(0).getString("system").contains("旅先"))
        val both = scenarioIds(MachineReview.review(upload, pkg(forActivities("walk", "travel")), png()))
        assertEquals(walk + ids, both)
    }

    @Test
    fun `a channel's preparer settings are checked the way the apps read them (platform AGENT A-6・A-8)`() {
        val agent = JSONObject(
            """{ "mode": "plan", "web": "on", "scenes": ["calendar", "season", "events"], "paths": ["calendar>season"],
                 "sources": [{ "name": "鎌倉市観光協会", "urls": ["https://www.trip-kamakura.example/"], "scenes": ["events"] }],
                 "skip": ["matome.example.com"], "topics": ["鎌倉彫"] }""",
        )
        val outcome = MachineReview.review(upload, pkg(manifest().put("agent", agent)), png())
        assertTrue("$outcome", outcome is Outcome.Passed)
        assertEquals("the preparer's samples can be made (DES-016 G-1)", true, JSONObject((outcome as Outcome.Passed).samplePrompts).getBoolean("agentPlan"))
        assertEquals(false, JSONObject((MachineReview.review(upload, pkg(), png()) as Outcome.Passed).samplePrompts).getBoolean("agentPlan"))
        assertEquals(listOf("bad_value"), codes(MachineReview.review(upload, pkg(manifest().put("agent", JSONObject().put("mode", "auto"))), png())))
        assertEquals(listOf("bad_value"), codes(MachineReview.review(upload, pkg(manifest().put("agent", JSONObject(agent.toString()).put("paths", JSONArray(listOf("calendar>spot"))))), png())))
    }

    @Test
    fun `a channel that turns local events off passes, and has no scene of them (API-CHANNEL-PACKAGE V-30)`() {
        val events = manifest().getJSONObject("talk").getJSONObject("events").put("localEvent", false)
        val outcome = MachineReview.review(upload, pkg(manifest().put("talk", manifest().getJSONObject("talk").put("events", events))), png())
        assertTrue("$outcome", outcome is Outcome.Passed)
        assertTrue(scenarioIds(outcome).none { it.startsWith("local-event-") })
    }

    /** platform API-CHANNEL-PACKAGE「場所と結んだ歌」: the song must be one the operator delivers; without the catalog it isn't checked. */
    @Test
    fun `a cue's song must be in the operator's catalog`() {
        val m = manifest().put("cues", JSONArray("""[{ "id": "hananohi", "trigger": { "type": "spot", "osm": "node/1" }, "narration": "add", "present": [{ "as": "song", "song": "hana" }] }]"""))
        val bad = MachineReview.review(upload, pkg(m), png(), songs = setOf("yuki"))
        assertEquals(listOf("unresolved_reference"), codes(bad))
        assertTrue((bad as Outcome.Failed).findings.single().detail.contains("hananohi"))
        assertTrue(MachineReview.review(upload, pkg(m), png(), songs = setOf("hana")) is Outcome.Passed)
        assertTrue(MachineReview.review(upload, pkg(m), png()) is Outcome.Passed)
        assertEquals(setOf("hana", "yuki"), TilesData.songIdsIn("""{"songs":[{"id":"hana"},{"id":"yuki"}]}"""))
    }

    /** platform AGENT A-9: a source on the exclusion list is turned away; scenes A-7 turns off are warned of, and pass. */
    @Test
    fun `agent sources on the exclusion list fail, and scenes that do nothing are warned of`() {
        val exclusion = ExclusionList.parse("""{"version":4,"entries":[{"match":{"domain":"matome.example.com"},"kind":"aggregator"}]}""")
        fun agent(sources: String) = manifest().put("agent", JSONObject("""{ "mode": "plan", "scenes": ["calendar", "season"], "sources": $sources }"""))
        val bad = MachineReview.review(upload, pkg(agent("""[{ "name": "まとめ", "urls": ["https://www.matome.example.com/kamakura"], "scenes": ["season"] }]""")), png(), exclusion = exclusion)
        assertEquals(listOf("bad_value"), codes(bad))
        assertTrue((bad as Outcome.Failed).findings.single().detail.contains("exclusion list (aggregator) (version 4)"))
        // Without the list the source isn't checked against it; talk.events.calendar is on when left out, so nothing is warned of.
        assertTrue(MachineReview.review(upload, pkg(agent("""[{ "name": "まとめ", "urls": ["https://www.matome.example.com/kamakura"], "scenes": ["season"] }]""")), png()) is Outcome.Passed)
        val noCalendar = agent("[]").apply { getJSONObject("talk").getJSONObject("events").put("calendar", false) }
        val warned = MachineReview.review(upload, pkg(noCalendar), png(), exclusion = exclusion) as Outcome.Passed
        assertEquals(listOf(MachineReview.AGENT_UNUSED), warned.warnings.map { it.code })
        assertTrue(warned.warnings.single().detail.contains("calendar"))
    }
}
