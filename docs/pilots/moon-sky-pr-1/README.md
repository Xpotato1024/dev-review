# 月の方角合わせ：Draft PR #1 のシャドー評価

初めて照合する場合は、ハーネスのルートで候補 SHA を下記の head と照合し、一致したら固定済みの票を1回診断する。数値の失敗と画面の未測を `plan.json` の `success_rule` に照らして次の担当作業を決め、独立レビューは未受領として扱う。この手順は保存票を読み、製品や実機は再測定しない。[照合用の2コマンドと次の作業](../../../README.md#moon-sky-の保存票を照合する)

**判定は `verify / incomplete_evidence`。** 既存幾何試験は5件合格した。独立に計算した反対方向付近の符号は11入力中2件で不一致。第1段階の「権限要求なしで方位・高度を変更できる」という画面操作は未測で、独立レビューも未受領。

対象は [xpotato-site/xpotato-moon-sky の Draft PR #1](https://github.com/xpotato-site/xpotato-moon-sky/pull/1)。公開 head とローカル SHA の一致は監督者が確認済み。今回、取得前後にローカル head `ec4f2162a74aefa601500d2511c7fa316e979053`、tree `ebbad889d86d8ba792d2bcf4e60b42372eba4283`、base `48a1d548db50ade892965df0ba49a0353e519092` が祖先であること、未追跡・無視ファイルを含め clean であることを確認した。

## 固定した条件と実測

実行前に[計画](plan.json)・[入力11組](cases.json)・[整数による参照計算](boundary.mjs)を固定した。計画 SHA-256 は `532074d264a348a1879c2e815ec7b1b0e0bd79c6e84d53ea0b001bbf33d42219`。Windows x64、Node v22.17.0 で候補のファイルを書込権限なしで読み込んだ。時間は個々の Node プロセス起動から終了までの単調時計による1回の測定。

| 対象 | 観測 | 時間 |
| --- | --- | ---: |
| PR が追加した既存幾何試験 | 5/5 合格、スキップ0 | 89 ms |
| 新入力での符号付き方位差 | 9/11 一致。正反対、前後0.25°、複数周回は仕様と一致 | 74 ms |
| 必須の手動画面操作 | `missing`。証拠票に観測行を作成せず | 未測 |
| 補足・製品ルートの既存 Node 試験 | 標準のパッケージ名 `astronomy-engine` を解決できず、個別の検査に入る前に終了1 | 88 ms |
| 補足・同じルート試験と同梱ライブラリ | テスト本体を変えず、メモリ内で読み込み先を配布用ブラウザー版の7関数・クラスに接続。11/11 合格 | 123 ms |

仕様の方向差は右が正の `[−180°, 180°)` で、真反対は `−180°`。[参照計算](boundary.mjs)は角度を 2⁻⁴⁵ 度単位の整数にし、差に整数周を加えて区間内の唯一の値を選ぶ。次の2組はどちらも正の方向差を持つ。

| 出発方位 → 目標方位（度） | 期待値（度） | 候補の返り値（度） |
| --- | ---: | ---: |
| 0 → 179.99999999999997 | +179.99999999999997 | −180 |
| 180.00000000000003 → 0 | +179.99999999999997 | −180 |

両方とも円周上の距離誤差は約 `2.84 × 10⁻¹⁴°`。観測した違いは関数が返す左右の符号で、画面表示や端末の指向誤差は測っていない。HTTP を使うブラウザー試験、実カメラ・磁気・GPS・スマホ、実天体との照合は今回の測定外。後段のカメラ重畳精度にも合格判定を付けていない。

## 評価当時の検証記録（dev-review #8）

判定には指定の dev-review #8 系列のローカル基点 `ae5daed79256d32724b9ed56cf6bfa8c261652fb` を使用した。公開 #8 の指定 SHA は `8152fc0471c442039abb12436a43ac3653288110`。今回の追加は評価資料とその回帰試験に限る。

当時はハーネスのルートで次の3コマンドを使用した。最初の2コマンドの期待終了値は1、保存票の回帰試験は0。回帰試験は[保存した候補の返り値](observations.json)から参照値を再計算する。製品を再測定する場合は、同じ候補の `experiments/sky-alignment/src/geometry.js` が公開する `signedAzimuthDelta` と入力11組を `compareBoundary(cases, signedAzimuthDelta)` に渡す。

```text
node cli.mjs validate-evidence docs/pilots/moon-sky-pr-1/plan.json docs/pilots/moon-sky-pr-1/evidence.json
node loop-cli.mjs docs/pilots/moon-sky-pr-1/snapshot.json docs/pilots/moon-sky-pr-1/plan.json docs/pilots/moon-sky-pr-1/evidence.json -
node --test tests/moon-shadow.test.mjs
```

ハーネス側は新規回帰3件を含む82件と独立検証33件がすべて合格した。製品PRの base との差分とハーネスの作業差分で `git diff --check` は終了0。

取得には製品側の Node 起動4回を要した。境界値の収集プロセスは終了0でも、値の照合結果は `fail` だった。当時の外側の判定1件からは、この失敗と画面証拠の欠測を同時に読み取れなかったため、証拠検証 CLI が返した `signed-antipode: fail` と `manual-chart-ui: missing` を併記した。
