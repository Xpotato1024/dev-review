# CI の結果を候補に結び付ける

監督者が凍結した候補を A、PR の base を B、両者をマージした checkout を M とする。テストの起動に失敗したとき、イベントの head A とジョブの失敗から `tested_sha: A`、`status: fail` の行を作ると、既存の受領処理はその行を A の製品失敗として受け取れる。次の手順は結果行を作る側で使う。保存済みの票は従来の方法で照合する。

1. 監督者が指定したスナップショットと試験 ID を選ぶ。観測は同じリポジトリ、項目、割当試行、CI ジョブの同じ実行回から取得する。別の実行回の断片しかない場合は取り込まない。
2. 起動直前にテストが使う作業ディレクトリで読み取った HEAD を `start_shas` に入れる。同じ開始時点の観測が複数あればすべて渡し、欠測は `[]` とする。同じディレクトリで試験終了時（起動失敗時はその直後）に観測した HEAD を `end_sha` に入れ、欠測は `null` とする。PR の head、base、マージ予定 SHA から欠測を埋めない。
3. 該当するテスト本体で合格を観測したら `passed`、検証条件の失敗を観測したら `assertion_failed`、起動失敗などで本体の未実行を確認したら `not_run`、実行や結果を確定できなければ `unknown` とする。ジョブ全体の終了値だけでは本体の結果を選べない。
4. [preflightCiTrial](../ci-trial.mjs) に上記の観測を渡す。`result` が返ったときだけ、そのフィールドを該当する結果行に使い、観測時刻・種類・成果物など通常の証拠を添える。`result: null` または入力エラーならその行を作らない。他に受領対象の行もなければ証拠票は未受領のままとする。

```js
// 監督者が固定した snapshot、試験 ID、M 上での起動失敗を表す合成観測
import { preflightCiTrial } from './ci-trial.mjs'; // リポジトリのルートから使用

const check = preflightCiTrial(snapshot, testId, {
  repo, item, attempt, trial_id, // 同じ試行の観測に付随する識別子
  start_shas: [M], end_sha: M, body: 'not_run',
});
// 候補が A なら { checkout: 'target_mismatch', body: 'not_run', result: null }
```

| 開始時の HEAD | 終了時の HEAD | 本体の観測 | 判定と結果行 |
| --- | --- | --- | --- |
| A | A | 合格 / 検証条件の失敗 | `matched`。実測した A で `pass` / `fail` |
| M | M | 合格 / 起動失敗 | `target_mismatch`。どちらも行なし。本体の観測は区別する |
| 欠測 / 同じ開始時点で A と M | A | 合格 | `missing_start` / `conflicting_start`。行なし |
| A | M / 欠測 | 合格 | `head_moved` / `missing_end`。行なし |
| A | A | 起動失敗 / 結果不明 | `matched`。本体は `not_run` / `unknown` で行なし |

合成反例はリポジトリのルートで `node --test tests/ci-trial.test.mjs` を実行して再現できる。PR が新しい head に進んだときは、その候補の計画と新しい観測を使う。

この照合は収集側が明示的に行う。CI イベントや入力値に署名はなく、観測の出所と同じジョブに属することは監督者が確認する。両端の HEAD が同じでも、途中の変更と復帰、未コミット変更までは検出できない。結果行の受領と独立レビューには既存の判定を使う。
