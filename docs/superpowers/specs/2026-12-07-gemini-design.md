# gemini 設計

## 目的

Claude Code から Gemini API の Gemini 4(`gemini-4-neon`・`gemini-4-carbon`)を呼び、次の 2 つに使う。

- **仕上げのレビュー：** Claude のサブエージェントや Codex と同じ材料を渡し、作成とは別の目で指摘だけを返してもらう。
- **設計の相談：** 設計案や別の案を出してもらい、メインの Claude が実物と照らして確かめてから使う。

Gemini API は手元のファイルを自分では読まないので、材料はメインの Claude が選び、プラグインのスクリプトが中身を読んで 1 回の依頼にまとめて送る。従量課金なので、1 回ごとのトークン数と概算金額を記録し、続けるか、サブスクで動く Antigravity CLI(`agy -p`)に切り替えるかを判断できるようにする。

## 使い方

入口はサブエージェント 2 つで、どちらも同じスクリプト `scripts/gemini.py` を呼ぶ。

| 入口 | 使う場面 | 返すもの | 既定のモデル |
|---|---|---|---|
| `gemini:gemini-reviewer` | 仕上げのレビュー | 指摘のリスト。修正はしない | Neon |
| `gemini:gemini-consult` | 設計案・別の案の相談 | 依頼に合わせた自由な形の回答 | Neon |

どちらも、ヒトが Gemini を指定したときだけ使う。エージェントの説明に「指定されたときだけ使う」と書き、Claude が自分から呼ばないようにする。

1. メインの Claude：依頼ファイル(後述)を書く。
2. メインの Claude：エージェントを呼び、依頼ファイルのパスと、必要ならモデルの指定(`carbon`・`compare`)を渡す。
3. エージェント：`python3 "${CLAUDE_PLUGIN_ROOT}/scripts/gemini.py" <review|ask> --request <依頼ファイル> [--model …] [--compare]` を Bash で 1 回だけ実行し、出力をそのまま返す。
4. スクリプト：材料を読んでまとめ、Gemini に送り、結果をファイルに書き、結果のパス・送ったファイルの一覧・費用の行を出力する。
5. メインの Claude：結果のファイルを読み、実物と照らして採否を決める。

結果を直接返さずファイルに書くのは、中継するエージェント(小さいモデル)に長い結果を写させると、要約や注釈が混ざることがあるため。メインはエージェントの返答ではなく結果のファイルを読む。

### 依頼ファイル

メインの Claude が書く Markdown。front matter に材料を並べ、本文に依頼を書く。

```markdown
---
files:
  - docs/design.md
  - src/app.py
git_diff: main...HEAD   # 任意。staged と書くと git diff --staged
---
(レビュー)依頼の目的と、会話で決めたことの短い一覧。経緯と作った側の判断理由は書かない。
(相談)Gemini にしてほしいことと、出してほしい形。
```

- `files` のパスは、依頼ファイルのあるフォルダではなく、スクリプトを実行したフォルダ(作業中のリポジトリ)からの相対パスか絶対パス。
- front matter はこの 2 つのキーだけを読む簡単な形にし、YAML のライブラリには頼らない。
- 依頼ファイルは作業の一時ファイルなので、リポジトリの外(Claude Code のスクラッチパッドなど)に置く。

依頼ファイルにまとめるのは、エージェントが引数を組み立て直すときにファイルが抜け落ちるのを防ぐため。エージェントに渡すのはパス 1 つになる。

### 外に出してよい範囲

材料はリポジトリの中身をそのまま Google に送る。リポジトリの AGENTS.md・CLAUDE.md が外部のサービスへ出してよい範囲を決めているときは、それに従って材料を選ぶ。エージェントの説明とスクリプトの使い方にこのことを書く。スクリプト自体は、送る前に送るファイルの一覧を出す以外の制限をかけない。

## Gemini に送る中身

1 回の `generateContent` に、`systemInstruction`(役割)と、本文 1 つを送る。

本文の並びは次のとおり。

```
<request>依頼ファイルの本文</request>
<file path="docs/design.md">
1: # 設計
2: ...
</file>
<git_diff spec="main...HEAD">
...
</git_diff>
```

- ファイルの各行に行番号を付ける。指摘の該当箇所を `パス:行` で書いてもらうため。
- 読めないファイル(UTF-8 として読めない、NUL を含む)があれば、送らずに止める。黙って外さない。

`systemInstruction` は入口ごとに変える。

- **review：** 作成とは別の目で、渡された材料だけを根拠に指摘する。依頼に書かれた決めたことは蒸し返さない。推測で埋めず、確かめが要ることは確かめが要ると書く。ファイルは直さず、指摘だけを次の形で返す。
- **ask：** 依頼に答える。知らない仕様は推測で埋めず、確かめが要ると書く。

review の指摘は、1 件ずつ次の形にする。重要度の高い順に並べ、指摘が無いときは「指摘なし」と書く。

```
### [重要度: 高|中|低] 見出し
- 該当箇所: docs/design.md:12-18
- 指摘:
- 根拠:
- 修正案:
```

## 送る前の確認

送る前に `countTokens`(課金されない)で入力のトークン数を数え、上限(既定 200,000 トークン、`--max-input-tokens` で変更)を超えたら送らずに止める。止めるときは、ファイルごとのトークン数の目安を出して、材料を絞るよう促す。

Neon で 200,000 トークンの入力は約 $0.6。上限をバイト数でなくトークン数で決めるのは、日本語と英語でバイトあたりのトークン数が大きく違うため。

## 結果と費用の記録

### 結果のファイル

`~/.local/state/claude-gemini/results/<日時>-<review|ask>-<モデル>.md` に、Gemini の本文と、末尾に費用の行を書く。`--compare` のときはモデルごとに 1 ファイル。

### 標準出力

```
結果: /Users/…/results/20261207-153012-review-gemini-4-neon.md
送ったもの: docs/design.md(3,210 tokens)、src/app.py(1,880 tokens)、git diff main...HEAD(2,400 tokens)
[gemini] review gemini-4-neon in=7,610 out=2,140(思考 1,600) 概算=$0.055 今月=$0.42 時間=48s
```

### 利用の記録

`~/.local/state/claude-gemini/usage.jsonl` に 1 回 1 行で追記する。失敗した呼び出しも書く。

| 項目 | 中身 |
|---|---|
| `ts` | 呼び出した日時(ISO 8601) |
| `mode` | `review` か `ask` |
| `cwd` | 実行したフォルダ |
| `backend` | `api`(将来 `agy`) |
| `model` | モデルの ID |
| `prompt_tokens`・`output_tokens`・`thoughts_tokens` | `usageMetadata` の `promptTokenCount`・`candidatesTokenCount`・`thoughtsTokenCount` |
| `cached_tokens` | `cachedContentTokenCount`(無ければ 0) |
| `est_usd` | 概算金額 |
| `seconds` | かかった秒数 |
| `status` | `ok`・`http_<コード>`・`timeout`・`blocked` |

概算金額は、入力 × 入力の単価 + (本文 + 思考)× 出力の単価で出す。思考のトークンは `candidatesTokenCount` に含まれず別に返るので、足して出力として扱う。キャッシュされた入力は安い単価になるが、概算では区別せず、高めに見積もる。

| モデル | 入力(1M トークン) | 出力(1M トークン) |
|---|---|---|
| `gemini-4-neon` | $3 | $15 |
| `gemini-4-carbon` | $4 | $20 |

`gemini.py usage [--month 2026-12]` で、月ごと・モデルごと・入口ごとの回数と概算の合計を出す。

## 失敗したとき

再試行はしない。並行して動くほかのレビュアーがあるので、Gemini だけ失敗しても全体は止めない。

| 失敗 | 振る舞い | 終了コード |
|---|---|---|
| 依頼ファイルの不備・読めないファイル・上限超え | 送らずに理由を出す | 2 |
| HTTP のエラー | ステータスコードと、本文の `error.status`・`error.message` をそのまま出す。402 のときは「前払いの残高が無い」と添える | 3 |
| 応答に本文が無い(`finishReason` が `SAFETY` など) | `finishReason` を出す | 3 |
| タイムアウト | タイムアウトと出す | 4 |

上限に当たったときのステータスコードは、まだ確かめていない。決め打ちで分岐せず、どのコードでも本文をそのまま出す。

## モデルの比較

`--compare` を付けると、同じ本文を Neon と Carbon に並行して送り、両方の結果のファイルを書き、標準出力に比較の表を付ける。

```
| モデル | 入力 | 出力(思考) | 概算 | 時間 |
|---|---|---|---|---|
| gemini-4-neon | 7,610 | 2,140(1,600) | $0.055 | 48s |
| gemini-4-carbon | 7,610 | 1,320(0) | $0.057 | 95s |
```

質の比較は、メインの Claude が 2 つの結果を読んで行う。

## キーと設定

API キーは macOS のキーチェーンから読む。アカウント名は `api-key`、サービス名はプラグインの設定 `keychain_service`(既定 `gemini-api-key`)で決める。

```sh
security add-generic-password -s gemini-api-key -a api-key -w   # キーを 2 回貼り付ける
echo '{"keychain_service":"<サービス名>"}' | claude plugin configure gemini@claude-mods --values-stdin   # 既定の名前で入れたなら不要
```

エージェントの本文の `${user_config.keychain_service}` は、Claude Code がエージェントを読み込むときに設定値へ置き換える。エージェントはこの値を `--keychain-service` でスクリプトに渡す。キーはリポジトリにも、コマンドの引数にも出さない。

## 将来 `agy -p` に切り替えるとき

スクリプトは「材料をまとめる」「モデルを呼ぶ」「結果を書いて記録する」を分け、モデルを呼ぶ部分だけを差し替えられるようにする。`--backend` は今は `api` だけを受け付ける。`agy` は、引数・標準入力の扱い・ファイルを書き換えさせない指定を `agy --help` で確かめてから足す。そのとき、まとめた本文をそのまま `agy -p --model <model>` に渡し、費用は `0`(サブスク)として記録する。

## 構成

```
claude-mods/
  gemini/
    .claude-plugin/plugin.json   名前・版・説明・設定(keychain_service)
    agents/gemini-reviewer.md    review を呼ぶ中継のエージェント
    agents/gemini-consult.md     ask を呼ぶ中継のエージェント
    scripts/gemini.py            材料をまとめる・呼ぶ・結果を書く・記録する
    tests/test_gemini.py         unittest(API とキーチェーンはモック)
```

エージェントは `tools: Bash`、`model: haiku`。中継だけをし、リポジトリを調べたり結果を要約したりしない。Bash は長く待つことがあるので、`timeout` を 600000 ミリ秒にして呼ぶ。スクリプトの HTTP のタイムアウトは既定 540 秒にして、Bash より先に終わるようにする。

Python は標準ライブラリだけを使う(`urllib.request`・`json`・`subprocess`・`argparse`・`concurrent.futures`)。

## テストと完了の条件

### 単体テスト

`python3 -m unittest discover -s gemini/tests`。API とキーチェーンはモックにし、課金しない。

- 依頼ファイルの読み取り(front matter の `files`・`git_diff`、本文)
- 本文の組み立て(行番号、`<file>`・`<git_diff>`)
- 読めないファイルと上限超えで、送らずに終了コード 2 になる
- 応答から本文だけを取り出す(`thought` の部分を除く、本文が無いとき `finishReason` を出す)
- 概算金額の計算と `usage.jsonl` への追記、`usage` の集計
- HTTP 402・429・500 とタイムアウトで、再試行せず理由を出して終わる

### 実機の確認

1. 小さなファイルで `gemini.py review` を直接実行し、結果のファイル・標準出力・`usage.jsonl` が書かれる。
2. 同じ材料で `--compare` を実行し、2 つの結果と比較の表が出る。
3. プラグインを入れ、Claude Code から `gemini:gemini-reviewer` と `gemini:gemini-consult` を呼び、エージェントが 1 回の Bash で結果のパスを返す。
4. AI Studio の Spend ページの金額が、`usage.jsonl` の概算の合計と大きく違わない。

### 完了の条件

- 単体テストがすべて通る。
- `claude plugin validate gemini` が通る。
- 実機の確認 1〜3 ができる(4 は使いながら確かめる)。
- リポジトリにキー・請求の情報・個人のパスが入っていない。

## 確かめが要ること

- 月の上限やプロジェクトの停止に当たったときの HTTP のステータスコード。
- `agy -p` の引数と、標準入力で大きな本文を受け取れるか(切り替えるとき)。
- サブスクの経路で業務のコードを送るときのデータの扱い(切り替えるとき)。
