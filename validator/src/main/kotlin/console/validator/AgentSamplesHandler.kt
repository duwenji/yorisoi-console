package console.validator

import io.github.duwenji.yorisoi.core.agent.PreparerModel
import com.amazonaws.services.lambda.runtime.Context
import com.amazonaws.services.lambda.runtime.RequestHandler
import io.github.duwenji.yorisoi.core.format.StationCheck
import io.github.duwenji.yorisoi.core.format.StationValidator
import io.github.duwenji.yorisoi.core.web.ExclusionList
import io.github.duwenji.yorisoi.core.web.Ledger
import io.github.duwenji.yorisoi.kit.calendar.SeasonObsFile
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import software.amazon.awssdk.core.sync.RequestBody
import software.amazon.awssdk.http.urlconnection.UrlConnectionHttpClient
import software.amazon.awssdk.services.bedrockruntime.BedrockRuntimeClient
import software.amazon.awssdk.services.dynamodb.DynamoDbClient
import software.amazon.awssdk.services.dynamodb.model.AttributeValue
import software.amazon.awssdk.services.dynamodb.model.GetItemRequest
import software.amazon.awssdk.services.s3.S3Client
import software.amazon.awssdk.services.s3.model.GetObjectRequest
import software.amazon.awssdk.services.s3.model.NoSuchKeyException
import software.amazon.awssdk.services.s3.model.PutObjectRequest
import software.amazon.awssdk.services.ssm.SsmClient
import software.amazon.awssdk.services.ssm.model.GetParameterRequest
import java.io.ByteArrayInputStream
import java.io.File
import java.nio.file.Files
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.util.zip.GZIPInputStream

/**
 * The AgentSamples Lambda (DES-016 G-1): the console API calls it, not waiting, with a run it has recorded as
 * running (`agent-samples/{submissionId}/{runId}.json` in the records bucket). It reads the submission's package
 * from the intake bucket, runs [AgentSamples] and writes the run again, done or failed.
 */
class AgentSamplesHandler(
    private val s3: S3Client = S3Client.builder().httpClient(UrlConnectionHttpClient.create()).build(),
    private val db: DynamoDbClient = DynamoDbClient.builder().httpClient(UrlConnectionHttpClient.create()).build(),
    private val ssm: SsmClient = SsmClient.builder().httpClient(UrlConnectionHttpClient.create()).build(),
    private val bedrock: BedrockRuntimeClient = BedrockRuntimeClient.builder()
        .httpClient(UrlConnectionHttpClient.builder().socketTimeout(Duration.ofSeconds(60)).build()).build(),
    private val env: (String) -> String = { System.getenv(it) ?: error("$it is not set") },
    private val clock: () -> Instant = Instant::now,
) : RequestHandler<Map<String, Any?>, String> {

    override fun handleRequest(event: Map<String, Any?>, context: Context?): String {
        val channelId = event["channelId"] as? String ?: return "no channelId"
        val submissionId = event["submissionId"] as? String ?: return "no submissionId"
        val runId = event["runId"] as? String ?: return "no runId"
        val key = "agent-samples/$submissionId/$runId.json"
        val run = readRecord(key)?.let(::JSONObject) ?: return "no run $key"
        val work = Files.createTempDirectory("agent-samples").toFile()
        val outcome = try {
            val result = runBlocking { samples(channelId, submissionId, LocalDate.parse(run.getString("date")), work) { context?.logger?.log(it) } }
            run.put("state", "done").put("result", result)
        } catch (e: Exception) {
            context?.logger?.log("agent samples failed: $e")
            run.put("state", "failed").put("error", e.toString().take(500))
        } finally {
            work.deleteRecursively()
        }
        outcome.put("finishedAt", clock().toString())
        s3.putObject(PutObjectRequest.builder().bucket(env("RECORDS_BUCKET")).key(key).contentType("application/json").build(), RequestBody.fromString(outcome.toString()))
        return "${outcome.getString("state")}: $key"
    }

    private suspend fun samples(channelId: String, submissionId: String, date: LocalDate, work: File, log: (String) -> Unit): JSONObject {
        val sub = db.getItem(
            GetItemRequest.builder().tableName(env("TABLE_NAME"))
                .key(mapOf("PK" to AttributeValue.fromS("CH#$channelId"), "SK" to AttributeValue.fromS("SUB#$submissionId"))).build(),
        ).item()
        val zipKey = sub?.get("intakeKey")?.s() ?: error("no package for $channelId/$submissionId")
        val zip = s3.getObjectAsBytes(GetObjectRequest.builder().bucket(env("INTAKE_BUCKET")).key(zipKey).build()).asByteArray()
        // It passed the machine review already; the signature isn't what the samples are for.
        val pkg = when (val r = StationValidator.checkArchive(zip, listedAs = null, verifier = Draft.ACCEPT_ANY, mediaStage = StationValidator.ALL_STAGES)) {
            is StationCheck.Ok -> r.station
            is StationCheck.Rejected -> error("the package doesn't read: ${r.code.json} ${r.detail}")
        }
        val places = JSONArray(parameter(env("SAMPLE_PLACES_PARAM"))).let { a ->
            (0 until a.length()).map { a.getJSONObject(it).let { o -> SamplePlace(o.getString("code"), o.getString("label")) } }
        }
        val profiles = JSONArray(env("MODELS")).let { a -> (0 until a.length()).associate { a.getJSONObject(it).let { o -> o.getString("id") to o.getString("profile") } } }
        val agentId = parameter(env("MODEL_AGENT_PARAM"))
        val hintsId = parameter(env("MODEL_HINTS_PARAM"))
        val bedrockModels = BedrockModels(bedrock)
        val models = SampleModels(
            agentId, hintsId,
            logged(bedrockModels.preparer(profiles[agentId] ?: error("no model $agentId")), log),
            bedrockModels.hints(profiles[hintsId] ?: error("no model $hintsId")),
        )
        return AgentSamples(TilesData(s3, env("TILES_BUCKET")), models, work).run(pkg, date, places)
    }

    /** [model], its failures written to the log: the preparer keeps only that it failed (kit-agent's `Preparer`). */
    private fun logged(model: PreparerModel, log: (String) -> Unit) = PreparerModel { system, turns, tools, mustUse ->
        try {
            model.call(system, turns, tools, mustUse)
        } catch (e: Throwable) {
            log("the preparer's call failed (turn ${turns.size}, ${turns.sumOf { it.toString().length }} characters): $e")
            throw e
        }
    }

    private fun parameter(name: String): String = ssm.getParameter(GetParameterRequest.builder().name(name).build()).parameter().value()

    private fun readRecord(key: String): String? = try {
        s3.getObjectAsBytes(GetObjectRequest.builder().bucket(env("RECORDS_BUCKET")).key(key).build()).asUtf8String()
    } catch (e: NoSuchKeyException) {
        null
    }
}

/** The delivered files as the tiles' bucket keeps them (gzipped or not), read once per run (DES-016 G-5). */
class TilesData(private val s3: S3Client, private val bucket: String) : SampleData {
    private val texts = HashMap<String, String?>()

    private fun text(key: String): String? = texts.getOrPut(key) {
        try {
            val bytes = s3.getObjectAsBytes(GetObjectRequest.builder().bucket(bucket).key(key).build()).asByteArray()
            gunzipped(bytes).toString(Charsets.UTF_8)
        } catch (e: NoSuchKeyException) {
            null
        }
    }

    override fun placeName(code: String): String? = text("municipality-points/${code.take(2)}.csv")?.let { csv -> placeIn(csv, code) }

    override fun ledger(prefecture: String): Ledger? = text("web-sources/$prefecture.json")?.let { runCatching { Ledger.parse(it) }.getOrNull() }

    override fun exclusion(): ExclusionList? = text("web-exclusion.json")?.let { runCatching { ExclusionList.parse(it) }.getOrNull() }

    /** The ids in the operator's song catalog (platform API-SONGS), or null when there is none to read. */
    fun songIds(): Set<String>? = text("songs/v1/catalog.json")?.let { runCatching { songIdsIn(it) }.getOrNull() }

    override fun seasonObs(season: Int): SeasonObsFile? = text("season-obs/$season.json")?.let { runCatching { SeasonObsFile.parse(it) }.getOrNull() }

    companion object {
        /** The name of [code] in a points' table (`code,name,lat,lon` rows, platform municipality-points.md). */
        fun placeIn(csv: String, code: String): String? = csv.lineSequence().map { it.split(',') }.firstOrNull { it.size >= 2 && it[0] == code }?.get(1)

        fun songIdsIn(catalog: String): Set<String> =
            org.json.JSONObject(catalog).getJSONArray("songs").let { a -> (0 until a.length()).map { a.getJSONObject(it).getString("id") }.toSet() }

        fun gunzipped(bytes: ByteArray): ByteArray =
            if (bytes.size >= 2 && bytes[0] == 0x1f.toByte() && bytes[1] == 0x8b.toByte()) GZIPInputStream(ByteArrayInputStream(bytes)).readBytes() else bytes
    }
}
