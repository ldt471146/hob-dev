package com.hob.client

import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.net.ServerSocket

/**
 * 配对/登录这一层的代码级验证：地址规整、连通性探测、登录、Cookie 提取。
 * 用 MockWebServer 起一个假的 Hob，不打真机、不跑模拟器。
 */
class HobApiTest {

    private lateinit var server: MockWebServer

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun base(): String = server.url("/").toString().trimEnd('/')

    private fun json(code: Int, body: String) = MockResponse()
        .setResponseCode(code)
        .setHeader("Content-Type", "application/json")
        .setBody(body)

    // ---- 地址规整 -------------------------------------------------------

    @Test
    fun normalizeAddsSchemeAndTrimsSlash() {
        assertEquals("https://hob.example.com", HobApi.normalize("https://hob.example.com/"))
        assertEquals("https://hob.example.com", HobApi.normalize("  hob.example.com  "))
        assertEquals("http://192.168.1.10:30148", HobApi.normalize("http://192.168.1.10:30148//"))
        assertEquals("https://hob.example.com/sub", HobApi.normalize("https://hob.example.com/sub"))
        assertEquals("https://hob.example.com", HobApi.normalize("https://hob.example.com/?a=1#b"))
    }

    @Test
    fun normalizeRejectsGarbage() {
        assertNull(HobApi.normalize(""))
        assertNull(HobApi.normalize("   "))
        assertNull(HobApi.normalize("ftp://hob.example.com"))
        assertNull(HobApi.normalize("https://user:secret@hob.example.com"))
        assertNull(HobApi.normalize("http://has space.example.com"))
    }

    @Test
    fun candidatesTryHttpsThenHttpWhenSchemeMissing() {
        assertEquals(
            listOf("https://hob.example.com", "http://hob.example.com"),
            HobApi.candidates("hob.example.com"),
        )
        assertEquals(listOf("http://10.0.0.5:30148"), HobApi.candidates("http://10.0.0.5:30148"))
        assertTrue(HobApi.candidates("").isEmpty())
    }

    // ---- 探测 -----------------------------------------------------------

    @Test
    fun probeAcceptsHobThatWantsLogin() {
        server.enqueue(json(401, """{"error":"未登录"}"""))
        assertNull(HobApi.probe(base()))
    }

    @Test
    fun probeRejectsSomethingThatIsNotHob() {
        server.enqueue(
            MockResponse().setResponseCode(200)
                .setHeader("Content-Type", "text/html")
                .setBody("<html><body>hello</body></html>"),
        )
        assertTrue(HobApi.probe(base()) is LoginResult.NotHob)

        server.enqueue(json(404, """{"error":"not found"}"""))
        assertTrue(HobApi.probe(base()) is LoginResult.NotHob)
    }

    @Test
    fun probeReportsUnreachablePort() {
        val closedPort = ServerSocket(0).use { it.localPort }
        val result = HobApi.login("http://127.0.0.1:$closedPort", "pw")
        assertTrue(result is LoginResult.Unreachable)
    }

    // ---- 登录 -----------------------------------------------------------

    @Test
    fun loginPostsJsonAndKeepsTheSessionCookie() {
        server.enqueue(
            json(200, """{"ok":true}""")
                .setHeader("Set-Cookie", "hob=abc123.deadbeef; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"),
        )
        val result = HobApi.login(base(), "s3cret")
        assertTrue(result is LoginResult.Success)
        val success = result as LoginResult.Success
        // 交给 WebView 的那一段必须只有 name=value
        assertEquals("hob=abc123.deadbeef", WebCookies.valueOf(success.setCookie))

        val recorded = server.takeRequest()
        assertEquals("POST", recorded.method)
        assertEquals("/api/login", recorded.path)
        assertTrue(recorded.getHeader("Content-Type")!!.startsWith("application/json"))
        assertEquals("""{"password":"s3cret"}""", recorded.body.readUtf8())
    }

    @Test
    fun loginWithWrongPasswordIsReportedAsSuch() {
        server.enqueue(json(401, """{"error":"密码不正确"}"""))
        assertTrue(HobApi.login(base(), "wrong") is LoginResult.WrongPassword)
    }

    @Test
    fun loginWithoutSetCookieIsAFailureNotASuccess() {
        server.enqueue(json(200, """{"ok":true}"""))
        val result = HobApi.login(base(), "pw")
        assertTrue(result is LoginResult.Failed)
        assertEquals("no-cookie", (result as LoginResult.Failed).reason)
    }

    @Test
    fun cookieValueIgnoresAttributesAndForeignCookies() {
        assertEquals("hob=token.sig", WebCookies.valueOf("hob=token.sig; Path=/; HttpOnly"))
        assertNull(WebCookies.valueOf("other=1; Path=/"))
        assertNull(WebCookies.valueOf("hob="))
    }

    /**
     * 可选的真机接口级验证：设了 HOB_TEST_SERVER 才跑（例如 http://127.0.0.1:30148）。
     * 用错误密码登录，期望服务器回 401 —— 证明请求格式被真实 Hob 认了。
     */
    @Test
    fun realServerAcceptsOurRequestShape() {
        val url = System.getenv("HOB_TEST_SERVER")?.trim()?.takeIf { it.isNotEmpty() } ?: return
        assertNull("探测 $url 应该认为它是一台 Hob", HobApi.probe(url))
        val result = HobApi.login(url, "definitely-not-the-password-${System.currentTimeMillis()}")
        assertTrue("真实 Hob 对错密码应该回 401，实际 $result", result is LoginResult.WrongPassword)
    }
}
