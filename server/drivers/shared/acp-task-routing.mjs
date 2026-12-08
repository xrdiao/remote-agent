import { taskBinding } from '../../agent/task-adapter.mjs';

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

export function withAcpWindowTask(definition, window, backend, isBackend) {
  const select = binding => isBackend(binding) ? backend : window;
  return {
    ...window,
    ...routeTaskOperations(select, 'steer'),
    planCreate(input, context) {
      const binding = taskBinding(definition, context.device, input);
      return select(binding) === backend ? backend.planCreate(input, binding, context) : window.planCreate(input, context);
    },
    async subscribeSignals(context, notify) {
      const stopWindow = await window.subscribeSignals(context, notify);
      const stopBackend = backend.subscribeSignals(context, notify);
      return () => { stopWindow?.(); stopBackend(); };
    },
  };
}
