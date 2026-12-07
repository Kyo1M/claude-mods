"""gemini.py の単体テスト。API とキーチェーンはモックにし、課金しない。

実行: python3 -m unittest discover -s gemini/tests
"""
import io
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "scripts"))
import gemini  # noqa: E402


def response(text="指摘なし", prompt=100, cand=20, thoughts=30, finish="STOP", thought_text=None):
    parts = [{"text": text}]
    if thought_text:
        parts.insert(0, {"text": thought_text, "thought": True})
    return {"candidates": [{"content": {"parts": parts}, "finishReason": finish}],
            "usageMetadata": {"promptTokenCount": prompt, "candidatesTokenCount": cand,
                              "thoughtsTokenCount": thoughts}}


class FakeResp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def http_error(code, status="RESOURCE_EXHAUSTED", message="quota"):
    body = json.dumps({"error": {"code": code, "status": status, "message": message}}).encode()
    return urllib.error.HTTPError("u", code, "x", {}, io.BytesIO(body))


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        self.state = self.dir / "state"
        self.env = mock.patch.dict(os.environ, {"CLAUDE_GEMINI_STATE_DIR": str(self.state)})
        self.env.start()
        self.cwd = os.getcwd()
        os.chdir(self.dir)

    def tearDown(self):
        os.chdir(self.cwd)
        self.env.stop()
        self.tmp.cleanup()

    def write(self, name, text):
        p = self.dir / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
        return p

    def usage(self):
        p = self.state / "usage.jsonl"
        return [json.loads(l) for l in p.read_text().splitlines()] if p.exists() else []


class ParseRequestTest(unittest.TestCase):
    def test_front_matter(self):
        files, diff, body = gemini.parse_request(
            "---\nfiles:\n  - a.md\n  - \"b c.py\"  # コメント\ngit_diff: main...HEAD\n---\n依頼です\n")
        self.assertEqual(files, ["a.md", "b c.py"])
        self.assertEqual(diff, "main...HEAD")
        self.assertEqual(body, "依頼です")

    def test_no_front_matter(self):
        self.assertEqual(gemini.parse_request("本文だけ"), ([], None, "本文だけ"))

    def test_errors(self):
        for text in ["---\nfiles:\n  - a\n本文", "---\nunknown: 1\n---\n本文",
                     "---\nfiles: a.md\n---\n本文", "---\nfiles:\n  - a\n---\n  \n"]:
            with self.subTest(text=text), self.assertRaises(gemini.InputError):
                gemini.parse_request(text)


class BuildPartsTest(Base):
    def test_numbered_files(self):
        self.write("src/a.py", "x = 1\ny = 2\n")
        req = self.write("req.md", "---\nfiles:\n  - src/a.py\n---\n見てください")
        parts = gemini.build_parts(req, self.dir)
        self.assertEqual(parts[0][1], "<request>\n見てください\n</request>")
        self.assertEqual(parts[1], ("src/a.py", '<file path="src/a.py">\n1: x = 1\n2: y = 2\n</file>'))

    def test_unreadable(self):
        (self.dir / "bin").write_bytes(b"a\0b")
        (self.dir / "sjis").write_bytes("日本".encode("shift_jis"))
        for name in ["bin", "sjis", "missing", "."]:
            req = self.write("req.md", f"---\nfiles:\n  - {name}\n---\n依頼")
            with self.subTest(name=name), self.assertRaises(gemini.InputError):
                gemini.build_parts(req, self.dir)

    def test_git_diff(self):
        run = lambda *a: subprocess.run(a, cwd=self.dir, check=True, capture_output=True)
        run("git", "init", "-q")
        self.write("a.txt", "1\n")
        run("git", "add", "a.txt")
        self.write("a.txt", "2\n")
        run("git", "add", "a.txt")
        req = self.write("req.md", "---\ngit_diff: staged\n---\n依頼")
        parts = gemini.build_parts(req, self.dir)
        self.assertEqual(parts[1][0], "git diff staged")
        self.assertIn("+2", parts[1][1])
        with self.assertRaises(gemini.InputError):
            gemini.run_git_diff("--output=x", self.dir)


class ExtractTest(unittest.TestCase):
    def test_skips_thoughts(self):
        self.assertEqual(gemini.extract_text(response("本文", thought_text="考え")), "本文")

    def test_blocked(self):
        with self.assertRaises(gemini.ApiError) as c:
            gemini.extract_text({"promptFeedback": {"blockReason": "SAFETY"}})
        self.assertIn("SAFETY", str(c.exception))
        with self.assertRaises(gemini.ApiError):
            gemini.extract_text(response("", finish="MAX_TOKENS"))

    def test_truncated_note(self):
        self.assertIn("MAX_TOKENS", gemini.extract_text(response("途中", finish="MAX_TOKENS")))

    def test_cost(self):
        self.assertAlmostEqual(gemini.cost("gemini-4-neon", 1_000_000, 1_000_000), 18.0)
        self.assertAlmostEqual(gemini.cost("gemini-4-carbon", 100, 50), (400 + 1000) / 1e6)


class PostTest(unittest.TestCase):
    def call(self, side_effect):
        with mock.patch("urllib.request.urlopen", side_effect=side_effect):
            return gemini.post("https://example.invalid/x", "k", {}, 1)

    def test_http_errors(self):
        for code, needle in [(402, "前払い"), (429, "RESOURCE_EXHAUSTED: quota"), (500, "HTTP 500")]:
            with self.subTest(code=code), self.assertRaises(gemini.ApiError) as c:
                self.call(http_error(code))
            self.assertIn(needle, str(c.exception))
            self.assertEqual(c.exception.status, f"http_{code}")

    def test_timeout(self):
        for exc in [socket.timeout(), urllib.error.URLError(socket.timeout())]:
            with self.subTest(exc=exc), self.assertRaises(gemini.Timeout):
                self.call(exc)


class GenerateTest(Base):
    def run_main(self, argv, urlopen):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(gemini, "read_key", return_value="KEY"), \
                mock.patch("urllib.request.urlopen", side_effect=urlopen) as m, \
                redirect_stdout(out), redirect_stderr(err):
            code = gemini.main(argv)
        return code, out.getvalue(), err.getvalue(), m

    def routed(self, generate):
        """countTokens と generateContent を URL で振り分けるモック。"""
        def f(req, timeout):
            body = json.loads(req.data)
            if req.full_url.endswith(":countTokens"):
                return FakeResp(json.dumps({"totalTokens": len(body["contents"][0]["parts"][0]["text"])}).encode())
            model = req.full_url.rsplit("/", 1)[1].split(":")[0]
            r = generate(model, body)
            if isinstance(r, Exception):
                raise r
            return FakeResp(json.dumps(r).encode())
        return f

    def test_review_writes_result_and_usage(self):
        self.write("a.md", "本文\n")
        req = self.write("req.md", "---\nfiles:\n  - a.md\n---\nレビューして")
        seen = {}

        def gen(model, body):
            seen["system"] = body["systemInstruction"]["parts"][0]["text"]
            seen["text"] = body["contents"][0]["parts"][0]["text"]
            return response("### [重要度: 高] x", prompt=1000, cand=100, thoughts=200)

        code, out, err, _ = self.run_main(["review", "--request", str(req)], self.routed(gen))
        self.assertEqual(code, 0, err)
        self.assertIn("レビュアー", seen["system"])
        self.assertIn('<file path="a.md">\n1: 本文', seen["text"])
        self.assertIn("送ったもの: a.md", out)
        result = pathlib.Path(out.split("結果: ")[1].splitlines()[0])
        self.assertTrue(result.read_text().startswith("### [重要度: 高] x"))
        self.assertIn("out=300(思考 200)", out)
        [rec] = self.usage()
        self.assertEqual((rec["mode"], rec["model"], rec["status"]), ("review", "gemini-4-neon", "ok"))
        self.assertAlmostEqual(rec["est_usd"], (1000 * 3 + 300 * 15) / 1e6)

    def test_ask_uses_alias(self):
        req = self.write("req.md", "設計案を出して")
        code, out, _, m = self.run_main(["ask", "--request", str(req), "--model", "carbon"],
                                        self.routed(lambda model, body: response("案")))
        self.assertEqual(code, 0)
        self.assertIn("ask gemini-4-carbon", out)
        self.assertTrue(any("gemini-4-carbon:generateContent" in c.args[0].full_url for c in m.call_args_list))

    def test_compare(self):
        req = self.write("req.md", "比べて")
        code, out, _, _ = self.run_main(["review", "--request", str(req), "--compare"],
                                        self.routed(lambda model, body: response(model)))
        self.assertEqual(code, 0)
        self.assertIn("| gemini-4-neon |", out)
        self.assertIn("| gemini-4-carbon |", out)
        self.assertEqual(len(list((self.state / "results").iterdir())), 2)
        self.assertEqual({r["model"] for r in self.usage()}, {"gemini-4-neon", "gemini-4-carbon"})

    def test_over_limit_does_not_send(self):
        self.write("big.md", "x" * 500)
        req = self.write("req.md", "---\nfiles:\n  - big.md\n---\n依頼")
        calls = []
        code, _, err, _ = self.run_main(["review", "--request", str(req), "--max-input-tokens", "100"],
                                        self.routed(lambda m, b: calls.append(m) or response()))
        self.assertEqual(code, gemini.EXIT_INPUT)
        self.assertIn("big.md: 約", err)
        self.assertEqual(calls, [])
        self.assertEqual(self.usage(), [])

    def test_http_error_is_recorded_without_retry(self):
        req = self.write("req.md", "依頼")
        calls = []

        def gen(model, body):
            calls.append(model)
            return http_error(402, "FAILED_PRECONDITION", "no credit")

        code, out, _, _ = self.run_main(["review", "--request", str(req)], self.routed(gen))
        self.assertEqual(code, gemini.EXIT_API)
        self.assertEqual(calls, ["gemini-4-neon"])
        self.assertIn("前払い", out)
        [rec] = self.usage()
        self.assertEqual((rec["status"], rec["est_usd"]), ("http_402", 0.0))

    def test_timeout_exit_code(self):
        req = self.write("req.md", "依頼")
        code, _, _, _ = self.run_main(["review", "--request", str(req)],
                                      self.routed(lambda m, b: socket.timeout()))
        self.assertEqual(code, gemini.EXIT_TIMEOUT)
        self.assertEqual(self.usage()[0]["status"], "timeout")

    def test_backend_other_than_api(self):
        req = self.write("req.md", "依頼")
        code, _, err, _ = self.run_main(["review", "--request", str(req), "--backend", "agy"],
                                        self.routed(lambda m, b: response()))
        self.assertEqual(code, gemini.EXIT_INPUT)
        self.assertIn("agy", err)


class UsageTest(Base):
    def test_month_summary(self):
        self.state.mkdir(parents=True)
        recs = [{"ts": "2026-12-01T10:00:00+09:00", "mode": "review", "model": "gemini-4-neon",
                 "status": "ok", "est_usd": 0.1},
                {"ts": "2026-12-02T10:00:00+09:00", "mode": "review", "model": "gemini-4-neon",
                 "status": "http_429", "est_usd": 0},
                {"ts": "2026-11-30T10:00:00+09:00", "mode": "ask", "model": "gemini-4-carbon",
                 "status": "ok", "est_usd": 5}]
        (self.state / "usage.jsonl").write_text("\n".join(json.dumps(r) for r in recs) + "\n壊れた行\n")
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(gemini.main(["usage", "--month", "2026-12"]), 0)
        self.assertIn("| review | gemini-4-neon | 2 | 1 | $0.100 |", out.getvalue())
        self.assertNotIn("carbon", out.getvalue())
        self.assertAlmostEqual(gemini.month_total("2026-11"), 5)


if __name__ == "__main__":
    unittest.main()
