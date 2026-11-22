package console.validator

import io.github.duwenji.yorisoi.core.agent.AgentTools
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

/**
 * Platform ADR-AGENT A-45: the relay builds Bedrock's toolConfig from its own copy of the tools' definitions
 * (packages/protocol/src/agent-tools.v1.json). The copy must be core-agent's, which the apps run.
 */
class AgentToolsCopyTest {
    @Test
    fun `the relay's copy is core-agent's own`() {
        val copy = JSONObject(File("../packages/protocol/src/agent-tools.v1.json").readText(Charsets.UTF_8))
        val packed = AgentTools::class.java.getResourceAsStream("agent-tools.v1.json")!!.bufferedReader(Charsets.UTF_8).readText()
        assertEquals(JSONObject(packed).toMap(), copy.toMap())
        assertEquals(AgentTools.load().version, copy.getInt("version"))
    }
}
