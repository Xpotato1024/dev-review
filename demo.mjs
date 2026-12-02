import { readFileSync } from 'node:fs';
import { runDemo } from './whole-flow.mjs';

const titles = {
  exit: '保存した終了記録', evidence: '初回の試験証拠を受領', review: '初回の独立レビューを受領',
  counterexample: 'Enter 後にフォーカスが外れる反例を受理', dependents_only: '依存項目だけのキュー',
  wrong_sha: '終了記録に別の候補 SHA を指定', stale_evidence: '修正版に旧証拠を提出',
  refrozen: '修正版で反例を必須試験に追加', retested: '修正版の試験証拠を受領',
  stop_all: '全体停止を指定', reverified: '修正版の独立レビューを受領',
};
const statuses = { verify: '確認待ち', review_ready: '人の判断待ち', blocked: '保留', rejected: '入力拒否' };
const reasons = {
  incomplete_evidence: '試験証拠が不足', independent_review_required: '独立レビューが未着',
  awaiting_decision: '必須試験と独立レビューが揃った', open_counterexample: '反例が未解決',
  RUN_TARGET_MISMATCH: '終了記録の対象が不一致', ARTIFACT_PIN_MISMATCH: '固定した証拠と不一致',
  stop_all: '全体停止', independently_reverified: '独立再検証による保留解除',
};
const candidates = { independent: '独立項目', dependent: '依存項目', counter: '対象項目', other: '別項目' };

function render({ steps }) {
  return ['架空のカウンターのレビュー', ...steps.map(row => {
    const details = [reasons[row.reason] ?? row.reason];
    if ('exit_code' in row) details.push('終了コード ' + row.exit_code);
    if ('dependent_count' in row) details.push('対象に依存する待機項目 ' + row.dependent_count + ' 件');
    if ('candidate' in row) details.push(row.candidate === null ? '次の候補なし' : '次の候補は' + candidates[row.candidate]);
    if (!row.matches_expected) details.push('期待と不一致');
    const branch = row.scenario === 'probe' ? '分岐・' : '';
    return branch + titles[row.stage] + '　' + (statuses[row.status] ?? row.status) + '（' + details.join('、') + '）';
  })].join('\n');
}

const args = process.argv.slice(2);
const json = args.length === 1 && args[0] === '--json';
if (args.length && !json) {
  process.stderr.write('使い方　node demo.mjs [--json]\n');
  process.exitCode = 2;
} else {
  try {
    const report = runDemo(name => readFileSync(new URL('./fixtures/' + name, import.meta.url)));
    process.stdout.write((json ? JSON.stringify(report) : render(report)) + '\n');
    process.exitCode = report.steps.every(row => row.matches_expected) ? 0 : 1;
  } catch {
    // Never echo fixture contents, parser locations, filesystem errors or command-line values.
    process.stderr.write(json ? '{"error":"DEMO_INPUT_ERROR"}\n' : '合成例の読み取りまたは照合に失敗しました。\n');
    process.exitCode = 2;
  }
}
