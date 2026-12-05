const closedWorkStates = new Set(['stopping', 'stopped', 'done', 'completed', 'cancelled', 'failed']);

export const fusionWorkClosed = work => !work || closedWorkStates.has(work.status);
export const pendingFusionPlan = work => work.plans.find(plan => plan.id === work.planId && !plan.confirmed && !plan.decision);

export function fusionAttention(run) {
  if (run.stopRequested || run.status === 'stopped') return [];
  const works = new Map(run.works.filter(work => !fusionWorkClosed(work)).map(work => [work.id, work]));
  const tasks = new Map(run.tasks.map(task => [task.id, task]));
  const latest = new Map(run.attempts.map(attempt => [attempt.taskId, attempt]));
  const attention = run.questions.filter(row => !row.answeredAt && works.has(row.workId) && !tasks.get(row.taskId)?.stopRequested)
    .map(row => ({ kind: 'question', workId: row.workId, taskId: row.taskId, questionId: row.id, text: row.text.slice(0, 200) }));
  for (const work of works.values()) {
    const plan = pendingFusionPlan(work);
    if (plan) attention.push({ kind: 'plan', workId: work.id, planId: plan.id, text: work.title });
  }
  const asking = new Set(attention.map(row => row.taskId));
  for (const task of tasks.values()) {
    if (works.has(task.workId) && task.status === 'awaiting_user' && !task.stopRequested
        && !latest.get(task.id)?.endedAt && !asking.has(task.id))
      attention.push({ kind: 'native', workId: task.workId, taskId: task.id, text: task.goal });
  }
  return attention;
}
