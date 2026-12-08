const operations = [
  'readSession', 'verifyBinding', 'send', 'readProgress', 'reconcile', 'prepareCancel', 'cancel', 'verifyCancel',
  'prepareApproval', 'approve', 'prepareQuestion', 'answerQuestion', 'readSettings', 'updateSettings',
  'manageSession', 'readQueue', 'queueAction',
];

export function routeTaskOperations(select, additional) {
  return {
    ...Object.fromEntries([...operations, additional].map(name => [
      name, (binding, ...args) => select(binding)[name](binding, ...args),
    ])),
    createSession(plan, context) { return select(plan.binding).createSession(plan, context); },
  };
}
