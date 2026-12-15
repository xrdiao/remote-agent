export const TASK_ADAPTER_VERSION: 1;

export type NativeId = string | number;
export type AdapterErrorKind = 'unsupported' | 'temporarily_unavailable' | 'outcome_unknown'
  | 'binding_mismatch' | 'definitely_not_applied';
export class TaskAdapterError extends Error {
  readonly kind: AdapterErrorKind;
  readonly code: string;
  readonly outcomeUnknown: boolean;
  constructor(kind: AdapterErrorKind, code?: string, options?: ErrorOptions);
}

export interface NativeSessionRef {
  bindingVersion: 1;
  app: string;
  transportId: string;
  transportAddress?: string;
  deviceId: string;
  projectScope?: string;
  projectPath?: string;
  threadId?: string;
  nativeSessionId?: string;
  windowId?: string;
  generationId?: string;
  session?: { title?: string; busy?: boolean; waiting?: string; dormant?: boolean };
}
export interface NativeProof {
  kind: string;
  source: string;
  exactIds: Readonly<Record<string, NativeId>>;
}
export interface OperationIdentity {
  taskId?: string;
  operationId?: string;
  clientRequestId?: string;
  idempotencyKey?: string;
}
export interface TaskAuthority extends OperationIdentity {
  scope: string;
  assertDevice?(): void;
  allowSession?(session: { app: string; workspace: string }): boolean;
  authorizeDispatch?(): void;
  beforeAction?(): void;
  beforeCreate?(): void;
  beforeSubmit?(proof: { requestId: string; threadId: string; method: string; messageId?: string }): void;
  beforeNativeCommit?(receipt: Readonly<Record<string, unknown>>): void;
  onLateReceipt?(receipt: Readonly<Record<string, unknown>>, source: string): void;
  onMaterialized?(receipt: { window_id: string; thread_id: string; transport: string }): void;
  onCreated?(receipt: { window_id?: string; thread_id: string; transport: string; model_unconfirmed?: boolean }): void;
}
export interface TaskContext extends OperationIdentity {
  device: string | { id: string };
  auth?: TaskAuthority;
  deps?: unknown;
  assertDevice?(): void;
}
export interface RuntimeAvailability {
  app: string;
  state: 'ready' | 'unavailable' | 'unknown';
  operations: Readonly<Record<string, { available: boolean; status: string; reason?: string }>>;
  sessions: NativeSessionRef[];
  observedAt: number;
  ready?: boolean;
  pendingWindows?: number;
  sdkVersion?: string;
  bundledCliVersion?: string;
  reason?: string;
}
export interface NativeCreationReceipt extends OperationIdentity {
  outcome: 'submitted' | 'not_submitted' | 'unknown';
  binding: NativeSessionRef;
  modelUnconfirmed?: boolean;
  observedAt: number;
  proof?: NativeProof;
  reason?: string;
}
export interface NativeSubmissionReceipt extends NativeCreationReceipt {
  nativeRequestId?: string;
  nativeMessageId?: string;
  nativeTurnId?: NativeId;
  generationId?: string;
  queued?: boolean;
  nativeQueueId?: string;
  pendingRequest?: PendingRequest;
  failure?: { code: string; message: string };
  nativeSubmission?: Readonly<Record<string, unknown>>;
}
export interface PendingRequest {
  kind: 'permission' | 'question';
  requestId: string;
  nativeToolUseId?: string;
  native?: Record<string, unknown>;
}
export interface InteractionRejection {
  kind: 'permission' | 'question';
  requestId: string;
  sessionID: string;
  receipt: string;
  messageID: string;
  callID: string;
}
export interface TaskObservation {
  modelEvidence?: { actual_model: string; source: string; assistant_uuid?: string; session_default_model?: string | null;
    submitted_settings?: { model: string | null; effort: string | null; fast: boolean | null } };
  state: 'idle' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  binding: NativeSessionRef;
  activeTurn?: { nativeMessageId?: string; nativeTurnId?: NativeId; generationId?: string };
  nativeActive?: boolean;
  pendingRequest?: PendingRequest;
  nativeMessageId?: string;
  nativeTurnId?: NativeId;
  generationId?: string;
  nativeQueue?: boolean;
  queuePromotion?: {
    queueId: string;
    requestId: string;
    nativeMessageId: string;
    nativeTurnId: NativeId;
  };
  accepted?: boolean;
  detached?: boolean;
  cancelToolReturned?: boolean;
  cancelAcknowledged?: boolean;
  submissionFailed?: boolean;
  recoveredSubmission?: { dispatchedAt: number; messageAt: number; userText: string };
  approvalReceipt?: { requestId: string; decision: 'once' | 'reject' } & (
    { toolUseId: string; nativeResultId?: string; nativeProgressId?: string; nativeAssistantId?: string }
    | { rpcRequestId: NativeId; sessionId: string; observed: string }
  );
  output?: string;
  waiting?: string;
  error?: string;
  errorCode?: string;
  retiredRequestId?: string;
  nativeSubmission?: Readonly<Record<string, unknown>>;
  reconciledRequestId?: string;
  queueId?: string;
  notSubmitted?: boolean;
  dispatchOccupancy?: 'clear' | 'occupied';
  dispatchLiveness?: 'idle' | 'gone' | 'unavailable';
  rejection?: { confirmed: boolean; completedAt: number; error: string; reason: string };
  observedAt: number;
  proof?: NativeProof;
  reason?: string;
}
export interface NativeActionReceipt extends OperationIdentity {
  action: 'cancel' | 'approve' | 'answer';
  cancelWaiting?: { reason: string; detail: string };
  outcome: 'confirmed' | 'acknowledged' | 'rejected' | 'unknown';
  binding: NativeSessionRef;
  requestId?: string;
  nativeMessageId?: string;
  nativeTurnId?: NativeId;
  generationId?: string;
  observedAt: number;
  proof?: NativeProof;
  reason?: string;
}
export interface SessionInput {
  app: string;
  thread_id?: string;
  window_id?: string;
  project_path?: string;
  operation_id?: string;
}
export interface TaskInput extends SessionInput {
  model: string;
  prompt?: string;
  project?: string;
  task_id?: string;
  when?: 'idle' | 'now' | 'queue';
}
export interface TaskRef extends TaskInput {
  native_request_id?: string;
  native_message_id?: string;
  native_turn_id?: NativeId;
  native_generation_id?: string;
}
export interface SendInput extends SessionInput {
  message: string;
  when?: 'idle' | 'now' | 'queue';
}
export type ProgressInput = { task: TaskRef; options?: { reconcileSubmission?: boolean; manualSubmission?: boolean; terminalOnly?: boolean; occupancy?: boolean } }
  | { args: SessionInput };
export interface CancelInput { task: TaskRef; options: { checkOnly?: boolean; binding?: unknown } }
export interface InteractionInput {
  task: TaskRef;
  options: { kind: 'permission' | 'question'; request_id: string; decision: 'once' | 'reject'; answers?: unknown[] };
}
export interface PreparedInteraction {
  binding: NativeSessionRef;
  requestId: string;
  nativeMessageId?: string;
  previousMessageId?: string;
  rejection?: InteractionRejection;
  approvalPlan?: {
    keepWaitingUntilConfirmed?: boolean;
    command?: { requestId: NativeId; turnId: NativeId; itemId: string };
    deferred?: boolean;
    retainError?: boolean;
    turnId?: NativeId;
    receipt?: { requestId: NativeId; itemId: string };
  };
  release?(): void;
}
export interface NativeSignal {
  app: string;
  binding?: NativeSessionRef;
  threadId?: string;
  windowId?: string;
  transportId?: string;
  nativeRequestId?: string;
  nativeMessageId?: string;
  nativeTurnId?: NativeId;
  generationId?: string;
  nativeQueueId?: string;
  reconcile?: boolean;
  terminal?: boolean;
  changed?: boolean;
  captureLocal?: boolean;
  poll?: boolean;
}
export type LedgerRow = Readonly<TaskRef & { [field: string]: unknown }>;
export type LedgerObservation = Readonly<Record<string, unknown>>;
export type LedgerUpdate = Record<string, unknown>;
export interface TaskLedgerEvidence {
  submitNote?: string;
  interruptedNote?: string;
  requiresSubmission?: boolean;
  preflight?(row: LedgerRow): LedgerUpdate | undefined;
  commit?(row: LedgerRow, receipt: LedgerObservation): LedgerUpdate;
  lateCreation?(row: LedgerRow, receipt: LedgerObservation): boolean;
  lateReceipt?(row: LedgerRow, receipt: LedgerObservation, source: string):
    { messageId: string; accepted?: boolean; note?: string; queueId?: string; submission?: LedgerObservation } | undefined;
  classifySubmission?(row: LedgerRow, proof: LedgerObservation): {
    disposition: 'not_submitted' | 'queued' | 'active' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
    note?: string; messageId?: string; queueId?: string; submission?: LedgerObservation;
  } | undefined;
  promotedReceipt?(row: LedgerRow, proof: LedgerObservation): string;
  canReconcile?(row: LedgerRow): boolean;
  canReconcileManually?(row: LedgerRow): boolean;
  competesForRecoveredMessage?(row: LedgerRow, receipt: { messageAt: number; userText: string }): boolean;
  canInspectInterruptedRouting?(row: LedgerRow): boolean;
  preflightUncommitted?(row: LedgerRow): boolean;
  durableCommit?(row: LedgerRow): boolean;
  requiresCommit?(row: LedgerRow): boolean;
  reset?(row: LedgerUpdate): void;
  reconcileApproval?(row: LedgerUpdate, proof?: LedgerObservation): boolean;
  confirmReject?(row: LedgerRow, proof: LedgerObservation): boolean;
  confirmInterruption?(row: LedgerRow, proof: LedgerObservation): boolean;
  capturePending?(row: LedgerRow): boolean;
  waitingEvidence?(row: LedgerRow, proof: LedgerObservation): { turnId?: NativeId; id?: NativeId } | undefined;
  directAddress?(receipt: LedgerObservation): boolean;
  directProof?(receipt: LedgerObservation, proof: LedgerObservation): boolean;
  startDiagnostic?(row: LedgerRow): { step(...fields: unknown[]): void };
  diagnosticError?(error: unknown): string;
}
export interface AgentTaskDefinition {
  id: string;
  task: {
    transports: Readonly<Record<string, string>>;
    createTransport?: string;
    addressing?: Readonly<Record<string, { windowId?: string; windowless?: boolean; otherWindows?: boolean; create?: boolean;
      identityScope?: 'window' | 'transport'; sendModes?: readonly ('idle' | 'queue' | 'now')[] }>>;
    windowless?: boolean;
  };
}
export interface TaskAdapter {
  contractVersion: 1;
  ledger?: Readonly<TaskLedgerEvidence>;
  probeRuntime(context: TaskContext): Promise<RuntimeAvailability>;
  listSessions(context: TaskContext, query: { app?: string; limit?: number; cursor?: string; routing?: unknown; free?: Function }):
    Promise<{ sessions: NativeSessionRef[]; route?: unknown }>;
  readSession(binding: NativeSessionRef, query: SessionInput & { limit?: number; before?: string }, context: TaskContext):
    Promise<{ messages: Array<{ role: string; text: string }>; [key: string]: unknown }>;
  validateTask(input: TaskInput): { model: string };
  planCreate(input: TaskInput, context: TaskContext): { input: TaskInput; binding: NativeSessionRef } |
    Promise<{ input: TaskInput; binding: NativeSessionRef }>;
  createSession(plan: { input: TaskInput; binding: NativeSessionRef }, context: TaskContext): Promise<NativeCreationReceipt>;
  verifyBinding(binding: NativeSessionRef, input: { args: SessionInput; preferred?: TaskRef }, context: TaskContext):
    Promise<{ binding: NativeSessionRef; proof: NativeProof }>;
  send(binding: NativeSessionRef, input: SendInput, context: TaskContext): Promise<NativeSubmissionReceipt>;
  readProgress(binding: NativeSessionRef, input: ProgressInput, context: TaskContext): Promise<TaskObservation>;
  reconcile(binding: NativeSessionRef, input: ProgressInput, context: TaskContext):
    Promise<TaskObservation | NativeSubmissionReceipt | null>;
  prepareCancel(binding: NativeSessionRef, input: CancelInput, context: TaskContext):
    Promise<{ supported: boolean; binding: NativeSessionRef; native?: unknown; reason?: string }>;
  cancel(binding: NativeSessionRef, input: CancelInput, context: TaskContext): Promise<NativeActionReceipt>;
  verifyCancel(binding: NativeSessionRef, input: ProgressInput, context: TaskContext): Promise<TaskObservation>;
  prepareApproval(binding: NativeSessionRef, input: InteractionInput, context: TaskContext): Promise<PreparedInteraction>;
  approve(binding: NativeSessionRef, preflight: PreparedInteraction, context: TaskContext): Promise<NativeActionReceipt>;
  prepareQuestion(binding: NativeSessionRef, input: InteractionInput, context: TaskContext): Promise<PreparedInteraction>;
  answerQuestion(binding: NativeSessionRef, preflight: PreparedInteraction, context: TaskContext): Promise<NativeActionReceipt>;
  subscribeSignals(context: unknown, notify: (signal: NativeSignal) => void): (() => void) | Promise<() => void>;
  readSettings?(binding: NativeSessionRef, input: SessionInput, context: TaskContext): Promise<unknown>;
  updateSettings?(binding: NativeSessionRef, input: SessionInput, context: TaskContext): Promise<unknown>;
  readQueue?(binding: NativeSessionRef, input: SessionInput, context: TaskContext): Promise<unknown>;
  queueAction?(binding: NativeSessionRef, input: SessionInput, context: TaskContext): Promise<unknown>;
  steer?(binding: NativeSessionRef, input: SendInput, context: TaskContext): Promise<NativeSubmissionReceipt>;
  manageSession?(binding: NativeSessionRef, input: SessionInput, context: TaskContext): Promise<unknown>;
}
export function defineTaskAdapter<T extends TaskAdapter>(implementation: T, capabilities?: Record<string, boolean>): Readonly<T>;
export function taskBinding(definition: AgentTaskDefinition, device: TaskContext['device'], value?: object): NativeSessionRef;
export function evidence(kind: string, binding: NativeSessionRef, ids?: Record<string, NativeId | undefined>): NativeProof;
export function sameBinding(binding: NativeSessionRef, seen?: NativeSessionRef): boolean;
export function hasExactEvidence(binding: NativeSessionRef, result?: { binding: NativeSessionRef, proof?: NativeProof }): boolean;
