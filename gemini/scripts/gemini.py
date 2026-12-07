#!/usr/bin/env python3
"""Gemini API をレビュアー(review)と相談役(ask)として呼ぶ。

使い方:
  gemini.py review --request <依頼ファイル> [--model neon|carbon|hydrogen] [--compare]
  gemini.py ask    --request <依頼ファイル> [--model neon|carbon|hydrogen] [--compare]
  gemini.py usage  [--month YYYY-MM]

依頼ファイルに並べたファイルの中身は Google の Gemini API(トークン数を数える countTokens と、
生成の generateContent)に送られる。リポジトリが外部に出してよい範囲を決めているときは、それに従って選ぶ。

設計: docs/superpowers/specs/2026-12-07-gemini-design.md
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import http.client
import json
import os
import pathlib
import secrets
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
MODEL_ALIASES = {"neon": "gemini-4-neon", "carbon": "gemini-4-carbon", "hydrogen": "gemini-4-hydrogen"}
# 1M トークンあたりの USD(入力, 出力)。思考のトークンは出力の単価
PRICES = {
    "gemini-4-neon": (3.0, 15.0),
    "gemini-4-carbon": (4.0, 20.0),
    "gemini-4-hydrogen": (1.5, 7.5),
}
DEFAULT_MODEL = "gemini-4-neon"
DEFAULT_KEYCHAIN_SERVICE = "gemini-api-key"
DEFAULT_MAX_INPUT_TOKENS = 200_000
# エージェントの Bash の上限 600 秒より先に終わるよう、
# キーチェーン 10 秒 + countTokens 30 秒 + 生成 480 秒 に収める
DEFAULT_TIMEOUT = 480
COUNT_TIMEOUT = 30

EXIT_INPUT, EXIT_API, EXIT_TIMEOUT = 2, 3, 4

SYSTEM_PROMPTS = {
    "review": """あなたはレビュアーです。成果物を作った人とは別の目で、渡された材料だけを根拠に問題を指摘してください。
- <request> に書かれた決めたことは蒸し返さないでください。
- 推測で埋めず、材料から判断できないことは「確かめが要る」と書いてください。
- ファイルを直した全文は書かず、指摘だけを返してください。
- 指摘は重要度の高い順に、1 件ずつ次の形で書いてください。指摘が無いときは「指摘なし」とだけ書いてください。

### [重要度: 高|中|低] 見出し
- 該当箇所: <ファイルのパス>:<行>(行番号は <file> の各行の先頭の番号)
- 指摘:
- 根拠:
- 修正案:
""",
    "ask": """<request> の依頼に答えてください。<file> と <git_diff> は参考の材料で、<file> の各行の先頭の番号は行番号です。
知らない仕様は推測で埋めず、「確かめが要る」と書いてください。""",
}


class InputError(Exception):
    """送る前に分かった不備(終了コード 2)。"""


class ApiError(Exception):
    """API の失敗(終了コード 3)。usage は応答から読めたトークン数。"""

    def __init__(self, message: str, status: str, usage: dict | None = None):
        super().__init__(message)
        self.status = status
        self.usage = usage


class Timeout(Exception):
    """タイムアウト(終了コード 4)。"""


# ---- 依頼ファイルと材料 ----------------------------------------------------

def _value(s: str) -> str:
    """front matter の値から、引用符と、引用符の外の「 #」以降のコメントを除く。"""
    s = s.strip()
    if s[:1] in ("'", '"'):
        end = s.find(s[0], 1)
        if end == -1:
            raise InputError(f"front matter の引用符が閉じていません: {s}")
        return s[1:end]
    return s.split(" #", 1)[0].strip()


def parse_request(text: str) -> tuple[str | None, list[str], str | None, str]:
    """front matter の root・files・git_diff と本文を取り出す。"""
    root = git_diff = None
    files: list[str] = []
    body = text
    lines = text.splitlines()
    if lines and lines[0].strip() == "---":
        try:
            end = next(i for i in range(1, len(lines)) if lines[i].strip() == "---")
        except StopIteration:
            raise InputError("依頼ファイルの front matter が --- で閉じていません")
        key = None
        for raw in lines[1:end]:
            if not raw.strip() or raw.lstrip().startswith("#"):
                continue
            if raw.startswith((" ", "\t")) and raw.strip().startswith("- "):
                if key != "files":
                    raise InputError(f"front matter の箇条書きは files の下にだけ書けます: {raw}")
                files.append(_value(raw.strip()[2:]))
                continue
            name, sep, rest = raw.partition(":")
            if not sep:
                raise InputError(f"front matter の行が読めません: {raw}")
            key, value = name.strip(), _value(rest)
            if key == "files":
                if value and value != "[]":
                    raise InputError("files は 1 行に 1 つずつ「  - パス」で書いてください")
            elif key == "root":
                root = value or None
            elif key == "git_diff":
                git_diff = value or None
            else:
                raise InputError(f"front matter に知らないキーがあります: {key}(root・files・git_diff だけ)")
        body = "\n".join(lines[end + 1:])
    body = body.strip()
    if not body:
        raise InputError("依頼ファイルの本文(依頼の中身)が空です")
    return root, files, git_diff, body


def read_text_file(path: pathlib.Path) -> str:
    if path.is_dir():
        raise InputError(f"files にフォルダが入っています: {path}(ファイルを 1 つずつ書いてください)")
    try:
        data = path.read_bytes()
    except OSError as e:
        raise InputError(f"読めないファイルがあります: {path}({e.strerror})")
    if b"\0" in data:
        raise InputError(f"テキストでないファイルがあります: {path}")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise InputError(f"UTF-8 で読めないファイルがあります: {path}")


def numbered(text: str) -> str:
    return "\n".join(f"{i}: {line}" for i, line in enumerate(text.splitlines(), 1))


def run_git_diff(spec: str, root: pathlib.Path) -> str:
    base = ["git", "diff", "--no-color", "--no-ext-diff", "--no-textconv"]
    if spec == "staged":
        args = base + ["--staged"]
    elif spec.startswith("-"):
        raise InputError(f"git_diff の指定が読めません: {spec}")
    else:
        args = base + [spec]
    r = subprocess.run(args, cwd=root, capture_output=True, text=True)
    if r.returncode != 0:
        raise InputError(f"git diff が失敗しました({spec}): {r.stderr.strip()}")
    if not r.stdout.strip():
        raise InputError(f"git diff が空です({spec})")
    return r.stdout


def resolve_root(root: str | None, files: list[str], git_diff: str | None) -> pathlib.Path | None:
    """相対パスと git diff の基準のフォルダ。実行したフォルダには頼らない。"""
    if root is None:
        if git_diff or any(not pathlib.Path(f).expanduser().is_absolute() for f in files):
            raise InputError("相対パスか git_diff を使うときは、front matter の root に"
                             "作業中のリポジトリの絶対パスを書いてください")
        return None
    r = pathlib.Path(root).expanduser()
    if not r.is_absolute() or not r.is_dir():
        raise InputError(f"root は存在するフォルダの絶対パスにしてください: {root}")
    return r


def build_parts(request_path: pathlib.Path) -> tuple[list[tuple[str, str]], pathlib.Path | None]:
    """送る本文の部品を (ラベル, 中身) で返す。最初は依頼の本文。"""
    root_s, files, git_diff, body = parse_request(read_text_file(request_path))
    root = resolve_root(root_s, files, git_diff)
    parts = [("request", f"<request>\n{body}\n</request>")]
    for f in files:
        p = pathlib.Path(f).expanduser()
        p = p if p.is_absolute() else root / p
        parts.append((str(p), f'<file path="{f}">\n{numbered(read_text_file(p))}\n</file>'))
    if git_diff:
        diff = run_git_diff(git_diff, root)
        parts.append((f"git diff {git_diff}({root})", f'<git_diff spec="{git_diff}">\n{diff}\n</git_diff>'))
    return parts, root


# ---- API ------------------------------------------------------------------

def read_key(service: str) -> str:
    try:
        r = subprocess.run(
            ["security", "find-generic-password", "-s", service, "-a", "api-key", "-w"],
            capture_output=True, text=True, timeout=10)
    except subprocess.TimeoutExpired:
        raise InputError("キーチェーンの読み出しが 10 秒で終わりませんでした(許可のダイアログを確かめてください)")
    if r.returncode != 0 or not r.stdout.strip():
        raise InputError(
            f"キーチェーンにキーがありません(サービス名 {service}、アカウント名 api-key)。"
            "README の「gemini のキーの登録と使い方」を参照してください")
    return r.stdout.strip()


def post(url: str, key: str, payload: dict, timeout: float) -> dict:
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(),
        headers={"x-goog-api-key": key, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            err = json.loads(raw).get("error", {})
            detail = f"{err.get('status', '')}: {err.get('message', '')}".strip(": ")
        except (ValueError, AttributeError):
            detail = raw[:500]
        hint = "(前払いの残高がありません。AI Studio の Billing を確かめてください)" if e.code == 402 else ""
        raise ApiError(f"HTTP {e.code} {detail}{hint}", f"http_{e.code}")
    except (socket.timeout, TimeoutError):
        raise Timeout(f"{timeout:.0f} 秒で応答がありませんでした")
    except urllib.error.URLError as e:
        if isinstance(e.reason, (socket.timeout, TimeoutError)):
            raise Timeout(f"{timeout:.0f} 秒で応答がありませんでした")
        raise ApiError(f"接続できませんでした: {e.reason}", "network")
    except ValueError as e:
        raise ApiError(f"応答が JSON として読めませんでした: {e}", "bad_response")
    except (OSError, http.client.HTTPException) as e:
        raise ApiError(f"接続が切れました: {e!r}", "network")


def count_tokens(model: str, key: str, text: str) -> int:
    d = post(f"{API_BASE}/{model}:countTokens", key,
             {"contents": [{"role": "user", "parts": [{"text": text}]}]}, COUNT_TIMEOUT)
    return int(d.get("totalTokens", 0))


def read_usage(d: dict) -> dict:
    u = d.get("usageMetadata") or {}
    thoughts = int(u.get("thoughtsTokenCount", 0))
    return {
        "prompt_tokens": int(u.get("promptTokenCount", 0)),
        # 思考のトークンは candidatesTokenCount に含まれず別に返る。どちらも出力の単価
        "output_tokens": int(u.get("candidatesTokenCount", 0)) + thoughts,
        "thoughts_tokens": thoughts,
        "cached_tokens": int(u.get("cachedContentTokenCount", 0)),
    }


def extract_text(d: dict) -> str:
    cands = d.get("candidates") or []
    if not cands:
        reason = (d.get("promptFeedback") or {}).get("blockReason", "不明")
        raise ApiError(f"応答に本文がありません(blockReason: {reason})", "blocked")
    c = cands[0]
    text = "".join(p.get("text", "") for p in (c.get("content") or {}).get("parts", [])
                   if not p.get("thought"))
    if not text.strip():
        raise ApiError(f"応答に本文がありません(finishReason: {c.get('finishReason', '不明')})", "blocked")
    if c.get("finishReason") not in (None, "STOP"):
        text += f"\n\n(応答は途中で止まりました。finishReason: {c['finishReason']})"
    return text


def cost(model: str, prompt_tokens: int, output_tokens: int) -> float:
    pin, pout = PRICES[model]
    return (prompt_tokens * pin + output_tokens * pout) / 1e6


class ApiBackend:
    """モデルを呼ぶ部分。agy -p に切り替えるときは、同じ generate を持つ別のクラスを足す。"""
    name = "api"

    def __init__(self, key: str, timeout: float):
        self.key, self.timeout = key, timeout

    def generate(self, model: str, system: str, text: str) -> dict:
        """戻り値: text と read_usage の項目。本文が無いときは usage を載せた ApiError。"""
        d = post(f"{API_BASE}/{model}:generateContent", self.key, {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": text}]}],
        }, self.timeout)
        usage = read_usage(d)
        try:
            return {"text": extract_text(d), **usage}
        except ApiError as e:
            e.usage = usage
            raise


# ---- 記録 -----------------------------------------------------------------

def state_dir() -> pathlib.Path:
    base = os.environ.get("CLAUDE_GEMINI_STATE_DIR")
    return pathlib.Path(base) if base else pathlib.Path.home() / ".local/state/claude-gemini"


def append_usage(record: dict) -> None:
    d = state_dir()
    d.mkdir(parents=True, exist_ok=True)
    with open(d / "usage.jsonl", "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


def load_usage() -> list[dict]:
    p = state_dir() / "usage.jsonl"
    if not p.exists():
        return []
    out = []
    for line in p.read_text(encoding="utf-8").splitlines():
        try:
            out.append(json.loads(line))
        except ValueError:
            continue
    return out


def month_total(month: str) -> tuple[float, int]:
    """(概算の合計, 費用が不明な回数)"""
    recs = [r for r in load_usage() if r.get("ts", "").startswith(month)]
    return (sum(r.get("est_usd") or 0 for r in recs),
            sum(1 for r in recs if r.get("est_usd") is None))


def write_result(mode: str, model: str, stamp: str, text: str) -> pathlib.Path:
    d = state_dir() / "results"
    d.mkdir(parents=True, exist_ok=True)
    while True:
        p = d / f"{stamp}-{secrets.token_hex(3)}-{mode}-{model}.md"
        try:
            with open(p, "x", encoding="utf-8") as f:
                f.write(text.rstrip() + "\n")
            return p
        except FileExistsError:
            continue


# ---- コマンド -------------------------------------------------------------

def resolve_model(name: str) -> str:
    model = MODEL_ALIASES.get(name, name)
    if model not in PRICES:
        raise InputError(f"知らないモデルです: {name}(neon・carbon・hydrogen か {'・'.join(PRICES)})")
    return model


def call_one(backend, mode: str, model: str, text: str, cwd: pathlib.Path, now: dt.datetime) -> dict:
    """1 つのモデルを呼び、記録し、成功なら結果のファイルを書く。例外は外に出さない。"""
    t0 = time.monotonic()
    rec = {"ts": now.isoformat(timespec="seconds"), "mode": mode, "cwd": str(cwd),
           "backend": backend.name, "model": model, "prompt_tokens": None, "output_tokens": None,
           "thoughts_tokens": None, "cached_tokens": None, "est_usd": None}
    text_out = None
    try:
        r = backend.generate(model, SYSTEM_PROMPTS[mode], text)
        text_out = r.pop("text")
        rec.update(r, status="ok")
    except ApiError as e:
        rec.update(e.usage or {}, status=e.status, error=str(e))
    except Timeout as e:
        # クライアントで切っても、サーバーでは処理が続いて課金されることがあるので費用は不明とする
        rec.update(status="timeout", error=str(e))
    except Exception as e:  # 想定外の失敗でも、ほかのモデルの結果を消さない
        rec.update(status="error", error=repr(e))
    if rec["prompt_tokens"] is not None:
        rec["est_usd"] = round(cost(model, rec["prompt_tokens"], rec["output_tokens"]), 6)
    elif rec["status"].startswith("http_"):
        rec["est_usd"] = 0.0  # HTTP のエラーでは生成されていない
    rec["seconds"] = round(time.monotonic() - t0, 1)
    append_usage(rec)
    if text_out is not None:
        rec["path"] = write_result(mode, model, now.strftime("%Y%m%d-%H%M%S"), text_out)
    return rec


def fmt_tokens(n) -> str:
    return "?" if n is None else f"{n:,}"


def cost_line(rec: dict, month: tuple[float, int]) -> str:
    est = "不明" if rec["est_usd"] is None else f"${rec['est_usd']:.3f}"
    unknown = f"(ほかに費用不明 {month[1]} 回)" if month[1] else ""
    return (f"[gemini] {rec['mode']} {rec['model']} in={fmt_tokens(rec['prompt_tokens'])} "
            f"out={fmt_tokens(rec['output_tokens'])}(思考 {fmt_tokens(rec['thoughts_tokens'])}) "
            f"概算={est} 今月=${month[0]:.2f}{unknown} 時間={rec['seconds']:.0f}s")


def cmd_generate(args) -> int:
    mode = args.command
    if args.backend != "api":
        raise InputError("--backend は今は api だけです(agy は未対応)")
    models = [DEFAULT_MODEL, "gemini-4-carbon"] if args.compare else [resolve_model(args.model)]
    parts, root = build_parts(pathlib.Path(args.request).expanduser())
    text = "\n\n".join(p for _, p in parts)
    print("送るもの: 依頼の本文" + "".join(f"、{label}" for label, _ in parts[1:]), flush=True)

    key = read_key(args.keychain_service)
    total = count_tokens(models[0], key, text)
    if total > args.max_input_tokens:
        sizes = "\n".join(f"  {label}: 約 {count_tokens(models[0], key, body):,} tokens"
                          for label, body in parts)
        raise InputError(
            f"入力が {total:,} トークンで、上限 {args.max_input_tokens:,} を超えています。"
            "トークン数を数えるため countTokens には送りました。"
            f"材料を絞ってください(--max-input-tokens で上限を変えられます)。\n{sizes}")
    print(f"入力: 約 {total:,} tokens", flush=True)

    backend = ApiBackend(key, args.timeout)
    now = dt.datetime.now().astimezone()
    cwd = root or pathlib.Path.cwd()
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(models)) as ex:
        recs = list(ex.map(lambda m: call_one(backend, mode, m, text, cwd, now), models))

    month = month_total(now.strftime("%Y-%m"))
    worst = 0
    for rec in recs:
        if "path" in rec:
            print(f"結果: {rec['path']}")
        else:
            print(f"失敗: {rec['model']}: {rec['error']}")
            worst = max(worst, EXIT_TIMEOUT if rec["status"] == "timeout" else EXIT_API)
        print(cost_line(rec, month))
    if args.compare:
        print("\n| モデル | 状態 | 入力 | 出力(思考) | 概算 | 時間 |\n|---|---|---|---|---|---|")
        for r in recs:
            est = "不明" if r["est_usd"] is None else f"${r['est_usd']:.3f}"
            print(f"| {r['model']} | {r['status']} | {fmt_tokens(r['prompt_tokens'])} "
                  f"| {fmt_tokens(r['output_tokens'])}({fmt_tokens(r['thoughts_tokens'])}) "
                  f"| {est} | {r['seconds']:.0f}s |")
    return worst


def cmd_usage(args) -> int:
    month = args.month or dt.datetime.now().astimezone().strftime("%Y-%m")
    rows: dict[tuple[str, str], list] = {}
    for r in load_usage():
        if not r.get("ts", "").startswith(month):
            continue
        acc = rows.setdefault((r.get("mode", "?"), r.get("model", "?")), [0, 0, 0, 0.0])
        acc[0] += 1
        acc[1] += r.get("status") != "ok"
        acc[2] += r.get("est_usd") is None
        acc[3] += r.get("est_usd") or 0
    if not rows:
        print(f"{month} の記録はありません")
        return 0
    print(f"{month}\n| 入口 | モデル | 回数 | うち失敗 | うち費用不明 | 概算 |\n|---|---|---|---|---|---|")
    for (mode, model), (n, fail, unknown, usd) in sorted(rows.items()):
        print(f"| {mode} | {model} | {n} | {fail} | {unknown} | ${usd:.3f} |")
    print(f"合計 ${sum(v[3] for v in rows.values()):.3f}(費用不明の回は含まない)")
    return 0


def make_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Gemini API をレビュアーと相談役として呼ぶ。依頼ファイルに並べたファイルの中身は "
                    "Google の Gemini API に送られる。")
    sub = p.add_subparsers(dest="command", required=True)
    for name in ("review", "ask"):
        s = sub.add_parser(name)
        s.add_argument("--request", required=True, help="依頼ファイル(front matter に root・files・git_diff)")
        s.add_argument("--model", default=DEFAULT_MODEL, help="neon(既定)・carbon・hydrogen")
        s.add_argument("--compare", action="store_true", help="Neon と Carbon に同じ本文を送って比べる")
        s.add_argument("--backend", default="api", help="今は api だけ")
        s.add_argument("--keychain-service", default=DEFAULT_KEYCHAIN_SERVICE)
        s.add_argument("--max-input-tokens", type=int, default=DEFAULT_MAX_INPUT_TOKENS)
        s.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT, help="生成の HTTP のタイムアウト(秒)")
    u = sub.add_parser("usage")
    u.add_argument("--month", help="YYYY-MM(既定は今月)")
    return p


def main(argv: list[str] | None = None) -> int:
    args = make_parser().parse_args(argv)
    try:
        if args.command == "usage":
            return cmd_usage(args)
        return cmd_generate(args)
    except InputError as e:
        print(f"生成には送っていません: {e}", file=sys.stderr)
        return EXIT_INPUT
    except ApiError as e:
        print(f"失敗: {e}", file=sys.stderr)
        return EXIT_API
    except Timeout as e:
        print(f"失敗: {e}", file=sys.stderr)
        return EXIT_TIMEOUT


if __name__ == "__main__":
    sys.exit(main())
