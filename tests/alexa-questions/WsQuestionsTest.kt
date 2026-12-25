package ai.codebuddy.lisa

import ai.codebuddy.lisa.websocket.LisaWebSocketClient
import ai.codebuddy.lisa.websocket.WsIncomingMessage
import ai.codebuddy.lisa.websocket.WsParser
import org.junit.Assert.*
import org.junit.Test

class WsQuestionsTest {
    private fun question(id: String, expires: Long = System.currentTimeMillis() + 60000) = """
        {"type":"confirmation_required","payload":{"id":"$id","tool":"Couleur","summary":"Quelle couleur ?",
        "risk":"low","classe":"info","expiresAt":$expires,"choix":[{"id":"c0","texte":"Bleu"},{"id":"c1","texte":"Vert"}]}}
    """.trimIndent()

    @Test fun parsesChoicesExpiryAndCapabilityWithLegacyDefaults() {
        val parser = WsParser()
        val q = parser.parse(question("q1")) as WsIncomingMessage.ConfirmationRequired
        assertEquals(listOf("c0", "c1"), q.choix.map { it.id })
        assertEquals("info", q.classe)
        assertNotNull(q.expiresAt)
        val enabled = parser.parse("""{"type":"authenticated","payload":{"sharedQuestions":true}}""") as WsIncomingMessage.Authenticated
        assertTrue(enabled.sharedQuestions)
        val legacy = parser.parse("""{"type":"confirmation_required","payload":{"id":"old","risk":"high"}}""") as WsIncomingMessage.ConfirmationRequired
        assertTrue(legacy.choix.isEmpty())
        assertNull(legacy.expiresAt)
        assertFalse((parser.parse("""{"type":"authenticated"}""") as WsIncomingMessage.Authenticated).sharedQuestions)
    }

    @Test fun removesOnlyTheAnsweredQuestionAndPreservesTheQueue() {
        val client = LisaWebSocketClient()
        val receive = client.javaClass.getDeclaredMethod("handleIncomingMessage", String::class.java).apply { isAccessible = true }
        fun feed(text: String) { receive.invoke(client, text) }
        feed(question("first"))
        feed(question("second"))
        assertEquals("first", client.pendingConfirmation.value?.id)
        feed("""{"type":"confirmation_resolved","payload":{"id":"other"}}""")
        assertEquals("first", client.pendingConfirmation.value?.id)
        feed("""{"type":"confirmation_resolved","payload":{"id":"first","status":"answered"}}""")
        assertEquals("second", client.pendingConfirmation.value?.id)
        client.dismissConfirmation("second")
        assertNull(client.pendingConfirmation.value)
        feed(question("expired", System.currentTimeMillis() - 1))
        assertNull(client.pendingConfirmation.value)
    }
}
