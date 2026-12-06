import type { TaskAuthority, TaskContext } from '../../agent/task-adapter.mjs';
export * from '../../agent/task-adapter.mjs';
export function taskContext(device: TaskContext['device'], auth?: TaskAuthority, deps?: unknown, request?: object): TaskContext;
