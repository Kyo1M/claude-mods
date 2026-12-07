#!/usr/bin/env python3
"""Gemini API をレビュアー(review)と相談役(ask)として呼ぶ。

使い方:
  gemini.py review --request <依頼ファイル> [--model neon|carbon|<ID>] [--compare]
  gemini.py ask    --request <依頼ファイル> [--model neon|carbon|<ID>] [--compare]
  gemini.py usage  [--month YYYY-MM]

設計: docs/superpowers/specs/2026-12-07-gemini-design.md
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import json
import os
import pathlib
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

API_BASE = "https://generativelanguage.googleapis.com/v1beta/models"
MODEL_ALIASES = {"neon": "gemini-4-neon", "carbon": "gemini-4-carbon"}
# 1M トークンあたりの USD(入力, 出力)。思考のトークンは出力の単価
PRICES = {"gemini-4-neon": (3.0, 15.0), "gemini-4-carbon": (4.0, 20.0)}
DEFAULT_MODEL = "gemini-4-neon"
DEFAULT_KEYCHAIN_SERVICE = "gemini-api-key"
DEFAULT_MAX_INPUT_TOKENS = 200_000
DEFAULT_TIMEOUT = 540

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
    """API の失敗(終了コード 3)。"""

    def __init__(self, message: str, status: str):
        super().__init__(message)
        self.status = status


class Timeout(Exception):
    """タイムアウト(終了コード 4)。"""


# ---- 依頼ファイルと材料 ----------------------------------------------------

def parse_request(text: str) -> tuple[list[str], str | None, str]:
    """front matter の files・git_diff と本文を取り出す。"""
    files: list[str] = []
    git_diff = None
    body = text
    lines = text.splitlines()
    if lines and lines[0].strip() == "---":
        try:
            end = next(i for i in range(1, len(lines)) if lines[i].strip() == "---")
        except StopIteration:
            raise InputError("依頼ファイルの front matter が --- で閉じていません")
        key = None
        for raw in lines[1:end]:
            line = raw.split(" #", 1)[0].rstrip()
            if not line.strip():
                continue
            if line.startswith((" ", "\t")) and line.strip().startswith("- "):
                if key != "files":
                    raise InputError(f"front matter の箇条書きは files の下にだけ書けます: {raw}")
                files.append(_unquote(line.strip()[2:].strip()))
                continue
            name, sep, value = line.partition(":")
            if not sep:
                raise InputError(f"front matter の行が読めません: {raw}")
            key, value = name.strip(), value.strip()
            if key == "files":
                if value and value != "[]":
                    raise InputError("files は 1 行に 1 つずつ「  - パス」で書いてください")
            elif key == "git_diff":
                git_diff = _unquote(value) or None
            else:
                raise InputError(f"front matter に知らないキーがあります: {key}(files・git_diff だけ)")
        body = "\n".join(lines[end + 1:])
    body = body.strip()
    if not body:
        raise InputError("依頼ファイルの本文(依頼の中身)が空です")
    return files, git_diff, body


def _unquote(s: str) -> str:
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
        return s[1:-1]
    return s


def read_text_file(path: pathlib.Path) -> str:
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


def run_git_diff(spec: str, cwd: pathlib.Path) -> str:
    if spec == "staged":
        args = ["git", "diff", "--staged"]
    elif spec.startswith("-"):
        raise InputError(f"git_diff の指定が読めません: {spec}")
    else:
        args = ["git", "diff", spec]
    r = subprocess.run(args, cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        raise InputError(f"git diff が失敗しました({spec}): {r.stderr.strip()}")
    if not r.stdout.strip():
        raise InputError(f"git diff が空です({spec})")
    return r.stdout


def build_parts(request_path: pathlib.Path, cwd: pathlib.Path) -> list[tuple[str, str]]:
    """送る本文の部品を (ラベル, 中身) で返す。最初は依頼の本文。"""
    files, git_diff, body = parse_request(read_text_file(request_path))
    parts = [("request", f"<request>\n{body}\n</request>")]
    for f in files:
        p = pathlib.Path(f).expanduser()
        p = p if p.is_absolute() else cwd / p
        if p.is_dir():
            raise InputError(f"files にフォルダが入っています: {f}(ファイルを 1 つずつ書いてください)")
        text = read_text_file(p)
        parts.append((f, f'<file path="{f}">\n{numbered(text)}\n</file>'))
    if git_diff:
        diff = run_git_diff(git_diff, cwd)
        parts.append((f"git diff {git_diff}", f'<git_diff spec="{git_diff}">\n{diff}\n</git_diff>'))
    return parts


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
            "README の「キーの登録」を参照してください")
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


def count_tokens(model: str, key: str, text: str, timeout: float = 60) -> int:
    d = post(f"{API_BASE}/{model}:countTokens", key,
             {"contents": [{"role": "user", "parts": [{"text": text}]}]}, timeout)
    return int(d.get("totalTokens", 0))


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
    pin, pout = PRICES.get(model, (0.0, 0.0))
    return (prompt_tokens * pin + output_tokens * pout) / 1e6


class ApiBackend:
    name = "api"

    def __init__(self, key: str, timeout: float):
        self.key, self.timeout = key, timeout

    def generate(self, model: str, system: str, text: str) -> dict:
        """戻り値: text・prompt_tokens・output_tokens・thoughts_tokens・cached_tokens"""
        d = post(f"{API_BASE}/{model}:generateContent", self.key, {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": text}]}],
        }, self.timeout)
        u = d.get("usageMetadata", {})
        thoughts = int(u.get("thoughtsTokenCount", 0))
        return {
            "text": extract_text(d),
            "prompt_tokens": int(u.get("promptTokenCount", 0)),
            "output_tokens": int(u.get("candidatesTokenCount", 0)) + thoughts,
            "thoughts_tokens": thoughts,
            "cached_tokens": int(u.get("cachedContentTokenCount", 0)),
        }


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


def month_total(month: str) -> float:
    return sum(r.get("est_usd", 0) for r in load_usage() if r.get("ts", "").startswith(month))


def write_result(mode: str, model: str, stamp: str, text: str, cost_line: str) -> pathlib.Path:
    d = state_dir() / "results"
    d.mkdir(parents=True, exist_ok=True)
    p = d / f"{stamp}-{mode}-{model}.md"
    p.write_text(f"{text.rstrip()}\n\n---\n{cost_line}\n", encoding="utf-8")
    return p


# ---- コマンド -------------------------------------------------------------

def resolve_model(name: str) -> str:
    return MODEL_ALIASES.get(name, name)


def call_one(backend, mode: str, model: str, text: str, cwd: pathlib.Path, now: dt.datetime) -> dict:
    t0 = time.monotonic()
    rec = {"ts": now.isoformat(timespec="seconds"), "mode": mode, "cwd": str(cwd),
           "backend": backend.name, "model": model, "prompt_tokens": 0, "output_tokens": 0,
           "thoughts_tokens": 0, "cached_tokens": 0, "est_usd": 0.0, "seconds": 0.0}
    try:
        r = backend.generate(model, SYSTEM_PROMPTS[mode], text)
    except (ApiError, Timeout) as e:
        rec.update(seconds=round(time.monotonic() - t0, 1),
                   status=e.status if isinstance(e, ApiError) else "timeout", error=str(e))
        append_usage(rec)
        return rec
    rec.update({k: r[k] for k in ("prompt_tokens", "output_tokens", "thoughts_tokens", "cached_tokens")},
               est_usd=round(cost(model, r["prompt_tokens"], r["output_tokens"]), 6),
               seconds=round(time.monotonic() - t0, 1), status="ok", text=r["text"])
    append_usage({k: v for k, v in rec.items() if k != "text"})
    return rec


def cost_line(rec: dict, month_usd: float) -> str:
    return (f"[gemini] {rec['mode']} {rec['model']} in={rec['prompt_tokens']:,} "
            f"out={rec['output_tokens']:,}(思考 {rec['thoughts_tokens']:,}) "
            f"概算=${rec['est_usd']:.3f} 今月=${month_usd:.2f} 時間={rec['seconds']:.0f}s")


def cmd_generate(args) -> int:
    mode = args.command
    cwd = pathlib.Path.cwd()
    if args.backend != "api":
        raise InputError("--backend は今は api だけです(agy は未対応)")
    models = [DEFAULT_MODEL, "gemini-4-carbon"] if args.compare else [resolve_model(args.model)]
    parts = build_parts(pathlib.Path(args.request).expanduser(), cwd)
    text = "\n\n".join(p for _, p in parts)

    key = read_key(args.keychain_service)
    total = count_tokens(models[0], key, text)
    if total > args.max_input_tokens:
        sizes = "\n".join(f"  {label}: 約 {count_tokens(models[0], key, body):,} tokens" for label, body in parts)
        raise InputError(f"入力が {total:,} トークンで、上限 {args.max_input_tokens:,} を超えています。"
                         f"材料を絞ってください(--max-input-tokens で上限を変えられます)。\n{sizes}")
    backend = ApiBackend(key, args.timeout)

    sent = "、".join(label for label, _ in parts[1:]) or "(依頼の本文だけ)"
    now = dt.datetime.now().astimezone()
    stamp = now.strftime("%Y%m%d-%H%M%S")
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(models)) as ex:
        recs = list(ex.map(lambda m: call_one(backend, mode, m, text, cwd, now), models))

    month = now.strftime("%Y-%m")
    month_usd = month_total(month)
    print(f"送ったもの: {sent}(入力 約 {total:,} tokens)")
    worst = 0
    for rec in recs:
        if rec["status"] != "ok":
            print(f"失敗: {rec['model']}: {rec['error']}")
            worst = max(worst, EXIT_TIMEOUT if rec["status"] == "timeout" else EXIT_API)
            continue
        line = cost_line(rec, month_usd)
        path = write_result(mode, rec["model"], stamp, rec["text"], line)
        print(f"結果: {path}")
        print(line)
    if args.compare and all(r["status"] == "ok" for r in recs):
        print("\n| モデル | 入力 | 出力(思考) | 概算 | 時間 |\n|---|---|---|---|---|")
        for r in recs:
            print(f"| {r['model']} | {r['prompt_tokens']:,} | {r['output_tokens']:,}({r['thoughts_tokens']:,}) "
                  f"| ${r['est_usd']:.3f} | {r['seconds']:.0f}s |")
    return worst


def cmd_usage(args) -> int:
    month = args.month or dt.datetime.now().astimezone().strftime("%Y-%m")
    rows: dict[tuple[str, str], list[float]] = {}
    for r in load_usage():
        if not r.get("ts", "").startswith(month):
            continue
        k = (r.get("mode", "?"), r.get("model", "?"))
        acc = rows.setdefault(k, [0, 0, 0.0])
        acc[0] += 1
        acc[1] += r.get("status") != "ok"
        acc[2] += r.get("est_usd", 0)
    if not rows:
        print(f"{month} の記録はありません")
        return 0
    print(f"{month}\n| 入口 | モデル | 回数 | うち失敗 | 概算 |\n|---|---|---|---|---|")
    for (mode, model), (n, fail, usd) in sorted(rows.items()):
        print(f"| {mode} | {model} | {n} | {fail} | ${usd:.3f} |")
    print(f"合計 ${sum(v[2] for v in rows.values()):.3f}")
    return 0


def make_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Gemini API をレビュアーと相談役として呼ぶ")
    sub = p.add_subparsers(dest="command", required=True)
    for name in ("review", "ask"):
        s = sub.add_parser(name)
        s.add_argument("--request", required=True, help="依頼ファイル(front matter に files・git_diff)")
        s.add_argument("--model", default=DEFAULT_MODEL, help="neon・carbon かモデルの ID")
        s.add_argument("--compare", action="store_true", help="Neon と Carbon に同じ本文を送って比べる")
        s.add_argument("--backend", default="api", help="今は api だけ")
        s.add_argument("--keychain-service", default=DEFAULT_KEYCHAIN_SERVICE)
        s.add_argument("--max-input-tokens", type=int, default=DEFAULT_MAX_INPUT_TOKENS)
        s.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT, help="HTTP のタイムアウト(秒)")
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
        print(f"送っていません: {e}", file=sys.stderr)
        return EXIT_INPUT
    except ApiError as e:
        print(f"失敗: {e}", file=sys.stderr)
        return EXIT_API
    except Timeout as e:
        print(f"失敗: {e}", file=sys.stderr)
        return EXIT_TIMEOUT


if __name__ == "__main__":
    sys.exit(main())
