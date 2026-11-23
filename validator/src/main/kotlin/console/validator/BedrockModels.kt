package console.validator

import io.github.duwenji.yorisoi.core.agent.PreparerModel
import io.github.duwenji.yorisoi.core.agent.Reply
import io.github.duwenji.yorisoi.core.agent.ToolDef
import io.github.duwenji.yorisoi.core.agent.ToolUse
import io.github.duwenji.yorisoi.core.agent.Turn
import org.json.JSONArray
import org.json.JSONObject
import software.amazon.awssdk.core.SdkNumber
import software.amazon.awssdk.core.document.Document
import software.amazon.awssdk.services.bedrockruntime.BedrockRuntimeClient
import software.amazon.awssdk.services.bedrockruntime.model.ContentBlock
import software.amazon.awssdk.services.bedrockruntime.model.ConversationRole
import software.amazon.awssdk.services.bedrockruntime.model.ConverseRequest
import software.amazon.awssdk.services.bedrockruntime.model.ConverseResponse
import software.amazon.awssdk.services.bedrockruntime.model.InferenceConfiguration
import software.amazon.awssdk.services.bedrockruntime.model.Message
import software.amazon.awssdk.services.bedrockruntime.model.SystemContentBlock
import software.amazon.awssdk.services.bedrockruntime.model.Tool
import software.amazon.awssdk.services.bedrockruntime.model.ToolChoice
import software.amazon.awssdk.services.bedrockruntime.model.ToolConfiguration
import software.amazon.awssdk.services.bedrockruntime.model.ToolInputSchema
import software.amazon.awssdk.services.bedrockruntime.model.ToolResultBlock
import software.amazon.awssdk.services.bedrockruntime.model.ToolResultContentBlock
import software.amazon.awssdk.services.bedrockruntime.model.ToolSpecification
import software.amazon.awssdk.services.bedrockruntime.model.ToolUseBlock
import java.math.BigDecimal

/**
 * The operator's Bedrock for the review's samples (DES-016 G-6), asked the way the AI relay asks it
 * (`api/src/relay/aws.ts`): the preparer's turns with the tools as `toolConfig` and, on the last turn, a tool it must
 * use; the hint maker with a plain message. Thinking stays off, its default.
 */
class BedrockModels(private val bedrock: BedrockRuntimeClient) {
    /** The preparer on [profile] (platform ADR-AGENT A-15): only the tools come back, its words are dropped. */
    fun preparer(profile: String): PreparerModel = PreparerModel { system, turns, tools, mustUse ->
        val reply = bedrock.converse(agentRequest(profile, system, turns, tools, mustUse))
        Reply(toolUses(reply), "")
    }

    /** The hint maker on [profile] (A-18): its text. */
    fun hints(profile: String): suspend (String, String) -> String = { system, user ->
        val reply = bedrock.converse(
            ConverseRequest.builder()
                .modelId(profile)
                .system(SystemContentBlock.fromText(system))
                .messages(Message.builder().role(ConversationRole.USER).content(ContentBlock.fromText(user)).build())
                .inferenceConfig(InferenceConfiguration.builder().maxTokens(MAX_OUTPUT_TOKENS).build())
                .build(),
        )
        reply.output()?.message()?.content().orEmpty().mapNotNull { it.text() }.joinToString("").trim()
    }

    companion object {
        /** As the relay's (MAX_AGENT_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS). */
        const val MAX_AGENT_OUTPUT_TOKENS = 2048
        const val MAX_OUTPUT_TOKENS = 1024

        /**
         * One preparer's turn. Claude takes the one tool by its name; the other models take 「any」 (as the relay,
         * platform ADR-AGENT A-16).
         */
        fun agentRequest(profile: String, system: String, turns: List<Turn>, tools: List<ToolDef>, mustUse: Boolean): ConverseRequest {
            val specs = tools.map { d ->
                Tool.fromToolSpec(ToolSpecification.builder().name(d.name).description(d.description).inputSchema(ToolInputSchema.fromJson(document(d.inputSchema))).build())
            }
            val config = ToolConfiguration.builder().tools(specs)
            if (mustUse) {
                config.toolChoice(
                    if (tools.size == 1 && profile.contains("anthropic")) ToolChoice.fromTool { it.name(tools.single().name) } else ToolChoice.fromAny { },
                )
            }
            val messages = turns.map { t ->
                when (t) {
                    is Turn.Input -> Message.builder().role(ConversationRole.USER).content(ContentBlock.fromText(t.text)).build()
                    is Turn.Asked -> Message.builder().role(ConversationRole.ASSISTANT).content(
                        t.uses.map { u -> ContentBlock.fromToolUse(ToolUseBlock.builder().toolUseId(u.id).name(u.name).input(document(u.input)).build()) },
                    ).build()
                    is Turn.Answers -> Message.builder().role(ConversationRole.USER).content(
                        t.answers.map { a ->
                            ContentBlock.fromToolResult(ToolResultBlock.builder().toolUseId(a.useId).content(ToolResultContentBlock.fromText(a.text)).build())
                        },
                    ).build()
                }
            }
            return ConverseRequest.builder()
                .modelId(profile)
                .system(SystemContentBlock.fromText(system))
                .messages(messages)
                .toolConfig(config.build())
                .inferenceConfig(InferenceConfiguration.builder().maxTokens(MAX_AGENT_OUTPUT_TOKENS).build())
                .build()
        }

        fun toolUses(reply: ConverseResponse): List<ToolUse> = reply.output()?.message()?.content().orEmpty().mapNotNull { b ->
            val use = b.toolUse() ?: return@mapNotNull null
            ToolUse(use.toolUseId(), use.name(), (json(use.input()) as? JSONObject) ?: JSONObject())
        }

        /** org.json to the SDK's documents and back, for the tools' schemas and inputs. */
        fun document(v: Any?): Document = when (v) {
            null, JSONObject.NULL -> Document.fromNull()
            is JSONObject -> Document.fromMap(v.keys().asSequence().associateWith { document(v.get(it)) })
            is JSONArray -> Document.fromList((0 until v.length()).map { document(v.get(it)) })
            is String -> Document.fromString(v)
            is Boolean -> Document.fromBoolean(v)
            is Int -> Document.fromNumber(v)
            is Long -> Document.fromNumber(v)
            is Double -> Document.fromNumber(v)
            is BigDecimal -> Document.fromNumber(v)
            is Number -> Document.fromNumber(v.toString())
            else -> Document.fromString(v.toString())
        }

        fun json(d: Document?): Any? = when {
            d == null || d.isNull -> JSONObject.NULL
            d.isMap -> JSONObject().also { o -> d.asMap().forEach { (k, v) -> o.put(k, json(v)) } }
            d.isList -> JSONArray().also { a -> d.asList().forEach { a.put(json(it)) } }
            d.isString -> d.asString()
            d.isBoolean -> d.asBoolean()
            d.isNumber -> number(d.asNumber())
            else -> JSONObject.NULL
        }

        private fun number(n: SdkNumber): Any = n.bigDecimalValue().let { b -> if (b.scale() <= 0) b.toLong() else b.toDouble() }
    }
}
