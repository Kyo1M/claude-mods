# claude-mods

Claude Code の mod(画面や動きを変える hooks プラグイン)と、作業を手伝うエージェントのプラグインを置くリポジトリです。リポジトリ全体がプラグインのマーケットプレイスになっているので、mod ごとに 1 行で入れられます。

## mod 一覧

| mod | できること | 前提 |
|---|---|---|
| [orca-split-editor](orca-split-editor/) | Ctrl+G か `/edit` で Orca のペインを上下に分割し、下側のエディタでプロンプトを書く。保存して閉じると書いた文がプロンプト欄に入る。`[Pasted text #N]` に折りたたまれた最後の貼り付けは、クリップボードと行数が合えば戻して開く | Orca 上の Claude Code、`$VISUAL` か `$EDITOR` |
| [copy-block](copy-block/) | 返答の中の貼り付け用ブロック(引き継ぎ文・Slack の文面など)の右上にコピーアイコン `⧉` を出す。クリックするとブロックの中身がクリップボードに入る。対象は、行頭から始まる閉じたブロックのうち、言語指定が無いか `markdown`・`md`・`text`・`txt` のもの(箇条書きの中のブロックとコードのブロックには出さない) | ターミナルの fullscreen 表示(アイコンのクリックに使う) |
| [flow-map](flow-map/) | 分析などの長い作業の流れ(目標に向かう本流の工程と、そこから分かれた枝)と現在地を、プロンプトの上の 1 行とペインに出す。記録はリポジトリの `docs/flows/<名前>.flow.yaml` に残るので、別のセッションや `/clear` の後も同じ現在地から続けられる。Claude が行を始める・終える・枝に分かれるたびに申告し、作業中に作ったファイルと PR は成果物として自動で付く。ペインは工程が左から右へ流れる図で、ドラッグで動かせ、箱を押すと成果物を開ける | ターミナル(ペインの自動表示は fullscreen 表示のとき) |
| [gemini](gemini/) | Gemini API(`gemini-4-neon`・`gemini-4-carbon`・`gemini-4-hydrogen`)を、仕上げのレビュー(`gemini:gemini-reviewer`)と設計の相談(`gemini:gemini-consult`)に呼ぶ。材料のファイルを行番号付きでまとめて送り、結果をファイルに書き、1 回ごとのトークン数と概算金額を記録する。`--compare` で Neon と Carbon を同じ材料で比べる | macOS のキーチェーンに入れた Gemini API の有料キー、Python 3 |

## 入れ方

Claude Code のプロンプト欄で次の 1 行を入力します。

```
/plugin install orca-split-editor --marketplace Kyo1M/claude-mods
```

マーケットプレイスの追加を聞かれたら `y` を押し、スコープは user を選びます。

対話なしで入れるとき(セットアップを Claude に任せるとき等)は、ターミナルで次の 2 行を実行します。

```sh
claude plugin marketplace add Kyo1M/claude-mods
claude plugin install orca-split-editor@claude-mods --scope user
```

ほかの mod を入れるとき・更新するときは、この節のコマンドの `orca-split-editor` を mod の名前(`copy-block` など)に置き換えます。

更新は `claude plugin marketplace update claude-mods` → `claude plugin update orca-split-editor@claude-mods` → Claude Code で `/reload-plugins` です。

### flow-map の使い方

計画の文書があるリポジトリで、Claude Code のプロンプト欄に `/flow init docs/plan.md` のように入力すると、Claude が文書からフローを作り、`docs/flows/<名前>.flow.yaml` に保存します。そのあとは、Claude が作業の区切りでフローを更新し、プロンプトの上の 1 行とペインに現在地が出ます。

| コマンド | すること |
|---|---|
| `/flow` | ペインを開く。接続していなければ、進行中のフローが 1 件ならそれに接続し、複数なら一覧を出す。フローが無ければ、会話から工程を整理してフローを作る |
| `/flow <名前>` | そのフローに接続する(進行中のフローが複数あるとき、終了したフローを見るとき) |
| `/flow init [文書]` | 文書からフローを作る |
| `/flow web` | 接続しているフローの全体図をブラウザで開く |
| `/flow off` | この会話の接続を外す(ファイルは変えない) |

フローは、目標と、本流の工程・枝で持ちます。操作は Claude が行うので、ヒトが覚えることはありません。

- 目標：何のための作業かの 1 行です。フローを作ったときに Claude が決め、返答の最後に 1 行で確認します
- 本流：その作業をしないと目標に着けない工程です。同じ目標の版上げ(v1 → v2)や、終わらないと先に進めない調査も本流に入ります
- 枝：しなくても目標に着ける作業(それた議論、別案、派生した作業)です。本流の工程か項目から分かれ、本流に合流する・結論だけ残して終わる・見送る、のどれかで終わります
- 本流か枝か迷った作業は、Claude が枝に置いて先に進め、返答の最後に 1 行で確認します。「本流に移して」「枝にして」と頼むと、状態・成果物・経路を残したまま移します
- 目標の変更、枝の見送り、大きくなった枝を別のフローに分けることは、Claude が先に確認します
- 現在地はセッションごとに持ちます。枝を別のセッションで進めても、自分の 1 行表示の現在地は変わりません

ペインには、本流の工程が左から右へ目標に向かう図と、その下の経路が出ます。枝は、分かれた元の工程の下に出ます。

- ボタンはこの説明では `[◀ 前]` のように括弧で書きます。ペインでは、キーを前に付けて `p: ◀ 前` のように出ます
- 図はドラッグで動かせます。`[◀ 前]`・`[次 ▶]` は隣の工程へ、`[現在地]` は現在地へ戻します。図の上でホイール(トラックパッドの二本指のスクロール)を回すと図が横に動き、下の領域の上では詳細・経路を送ります。箱の中の題や項目は、箱の幅で折り返して全文を出します
- 工程や枝の箱を押すと、下の領域に項目・完了の条件・成果物が出ます。枝では、分かれた元と終わり方(合流先・結論・理由)も出ます。`[経路へ]` か図の何も無いところを押すと経路に戻ります
- 項目の右端の `S2` は、ほかのセッションの現在地です(最後の申告から 12 時間以内のものだけ)。`↳` は、終わっていない枝が分かれている項目です
- 見出しの `S1`・`S2` を押すと、そのセッションの ID と `[コピー]` が出ます
- ボタンの行の右端の `[閉じる]`(右上の `✕` と同じ)でペインだけを閉じます。セッションは閉じません。`/flow` でまた開けます
- `[全体図]`(キー `o`)か `/flow web` で、工程・枝・項目をすべて出した全体図をブラウザで開きます。合流した枝からは、合流先の工程の手前へ線を引きます。ページは `~/.claude/flow-map/pages/<フォルダ名>-<フロー名>-<8 桁>/` に置かれ、フローの更新とターンの開始・終了に合わせて描き直されます(ページは 2 秒おきに読み直す)。箱を押すとその箱の経路に、見出しのセッションを押すとそのセッションが進めた行に絞ります。箱の中の `S1` を押すとセッションの ID をコピーします。書き直しを止めるときは、そのフォルダを消します
- ペインのどこか(図の箱、図の何も無いところ、ボタン、下の領域)を押すと、ペインがキーを受けます。プロンプトに文字があるときは、キーはプロンプトに残ります
- 接続している間は 3 秒おきにファイルを確認するので、別のセッションや別の Claude が進めた分もそのまま映ります
- fullscreen でない表示ではマウスが届かないので、`ctrl+x` に続けて `tab` でペインに入り、ボタンの左のキー(`n` で次の工程など)で操作します。`Esc` でプロンプトに戻ります

- 成果物が自動で付くのは、そのセッションで Claude が最初に申告した後に、拡張子が一覧(`md,pptx,docx,xlsx,pdf,html,ipynb`)にある新しいファイルを作ったときと、`gh pr create` で PR を作ったときです。そのセッションの現在の行(枝で作業していればその枝)に付きます。現在の行が空のときと、スクリプトが書き出したファイルで、そのターンの中で現在の行が変わっていたときは、Claude にどの行の成果物か申告するよう頼みます。
- 置き場のフォルダ(`docs/flows/`)があるリポジトリでは、フローに接続していないときに Claude が計画・設計の文書(`docs/superpowers/specs/` などの md や、名前に `plan`・`design`・`計画`・`設計` を含む md)を書くと、Claude がその文書からフローを作ります。使いたいリポジトリには `docs/flows/.gitkeep` を置いてください。フォルダが無いリポジトリでは自動では作りません。
- フローのファイルの置き場は、作業ツリー(git worktree ならその worktree)のルートからの相対パスで決まります。worktree やブランチごとに、そのブランチの時点の内容が出ます。
- mod はフローのファイルを書くだけで、コミットはしません。フローの更新は作業のコミットに含めて、早めに PR にします。別のブランチや worktree で開いたセッションには、取り込む前の古い内容が出るか、フローが見つかりません。2 つのブランチで別々に更新すると、取り込むときに `log` と `sessions` が衝突することがあります。
- 0.6.0 からフローのファイルは `version: 2` です。`version: 1` のファイルも読め(横道は枝として読む)、次に更新したときに `version: 2` で書きます。0.5.0 以前の mod が動いているセッションは `version: 2` のファイルを読めないので、`/reload-plugins` を実行します。
- 設定は、ユーザーの settings の `pluginConfigs` に入ります(プロジェクトの settings は読まれません)。

| 設定 | 既定の値 | 意味 |
|---|---|---|
| `flow_dir` | `docs/flows` | フローのファイルの置き場。カンマで区切ると複数の置き場を探し、新しいフローは最初の置き場に作る |
| `auto_open_pane` | `true` | fullscreen 表示で、接続したときにペインを自動で開く |
| `auto_create` | `true` | 置き場のフォルダがあるリポジトリで、フローに接続していないときに Claude が計画・設計の文書を書いたら、その文書からフローを作る |
| `artifact_extensions` | `md,pptx,docx,xlsx,pdf,html,ipynb` | 自動で成果物として拾うファイルの拡張子 |

```sh
echo '{"flow_dir":"docs/flows,analysis/flows"}' | claude plugin configure flow-map@claude-mods --values-stdin
```

### gemini のキーの登録と使い方

Gemini API のキーを macOS のキーチェーンに入れます。ターミナルで次を実行し、聞かれた 2 回ともキーを貼り付けます(キーはコマンドの履歴に残りません)。

```sh
security add-generic-password -U -s gemini-api-key -a api-key -w
```

別のサービス名で入れたときは、プラグインの設定でその名前を指定します。

```sh
echo '{"keychain_service":"<サービス名>"}' | claude plugin configure gemini@claude-mods --values-stdin
```

使うときは、Claude Code に「Gemini でもレビューして」「Gemini(Carbon)に設計案を相談して」のように頼みます。Claude が依頼ファイルを書いてエージェントを呼び、結果のファイルを読んで使います。依頼ファイルは次の形です(詳しくは[設計書](docs/superpowers/specs/2026-12-07-gemini-design.md))。

```markdown
---
root: /絶対パス/作業中のリポジトリ   # files の相対パスと git_diff の基準
files:
  - docs/design.md
git_diff: main...HEAD               # 任意。staged と書くと git diff --staged
---
(レビュー)依頼の目的と、決めたことの短い一覧
(相談)Gemini にしてほしいことと、出してほしい形
```

- 送ったファイルの中身は Google の Gemini API に渡ります。トークン数を数える countTokens にも送るので、入力の上限を超えて生成を止めたときも渡っています。リポジトリの AGENTS.md などが外部に出してよい範囲を決めているときは、それに従って材料を選びます。
- 結果と利用の記録は `~/.local/state/claude-gemini/` に置かれます。月ごとの回数と概算金額は `python3 gemini/scripts/gemini.py usage` で見られます。
- 概算金額はキャッシュの割引を考えない高めの見積もりです。実際の請求は AI Studio の Spend ページで確かめます。

### orca-split-editor のキー割り当て

mod は本体の Ctrl+G(外部エディタ)を横取りできないため、`~/.claude/keybindings.json` で Ctrl+G を `/edit` の実行に割り当て直します。標準の外部エディタは既定の Ctrl+X Ctrl+E で引き続き使えます。

```json
{
  "$schema": "https://www.schemastore.org/claude-code-keybindings.json",
  "$docs": "https://code.claude.com/docs/en/keybindings",
  "bindings": [
    { "context": "Chat", "bindings": { "ctrl+g": "command:edit" } }
  ]
}
```

`command:edit` は、`/edit` を打ったのと同じように実行する割り当てです。Orca の外では Ctrl+G を押してもエディタは開かず、トーストで知らせるだけになります。キー割り当てを変えなくても `/edit` で使えます。

## 手元で開発する

このリポジトリのフォルダをマーケットプレイスとして登録すると、インストールした mod はこのフォルダから直接読み込まれます。

```sh
claude plugin marketplace add ~/Developer/claude-mods
claude plugin install orca-split-editor@claude-mods --scope user
```

ファイルを直したら、Claude Code で `/reload-plugins` を実行すると反映されます。GitHub から入れている環境に届けるときは、`<mod 名>/.claude-plugin/plugin.json` の `version` を上げてから push します(入れた側は版の番号で入れ替わるため)。

確認は mod ごとに次の 2 つで行います。

```sh
claude plugin validate orca-split-editor
claude plugin test orca-split-editor
```

gemini はスクリプトの単体テスト(`python3 -m unittest discover -s gemini/tests`)も通します。

新しい mod は `<mod 名>/` にフォルダを作り、`.claude-plugin/marketplace.json` の `plugins` とこの README の一覧に追記します。設計書は `docs/superpowers/specs/` に置きます。

## ライセンス

[MIT License](LICENSE) です。
