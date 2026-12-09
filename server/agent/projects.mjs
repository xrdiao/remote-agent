import { agentDefinitions } from '../agents/definitions.mjs';
import { runAdapterMethod } from '../apps/index.mjs';
import { ConversationRef, SessionBinding } from '../session/binding.mjs';
// 项目与会话：项目目录、窗口复用、会话切换
import path from 'node:path';
import { workspaces, workspaceLabel } from '../../lib/files.mjs';
import { normPath, samePath } from '../../lib/platform.mjs';
import { readScope } from '../read-scope.mjs';
import { fusionProject } from '../fusion/state.mjs';
import { safeHomePath, projectList, createProjectFolder } from './project-paths.mjs';

export const methods = {
  showProjects(dir) {
    this.emit({ t: 'projects', ...projectList(dir || '') });
  },
  workspaceByRoot(root, host) {
    if (host) throw new Error('请选择目标机器的 Remote Agent 打开该项目');
    return workspaces().find(row => samePath(row.root, root)) || null;
  },

  // Only local workspaces: remote (SSH / Cursor cloud agent) files are not read from the phone.
  async currentRoots(knownRoots, knownImageProject) {
    const binding = ConversationRef.capture(this);
    const previous = binding.sessionProject;
    let imageProject = knownImageProject ?? (knownRoots === previous?.roots && previous?.generation === binding.sel
      ? previous.imageProject : null);
    const captureImageProject = project => { imageProject = project; };
    const roots = knownRoots ?? await runAdapterMethod(this, 'currentRoots', captureImageProject);
    binding.assertCurrent(this);
    readScope.getStore()?.throwIfAborted();
    if (this.connectionView && !this.connectionView.matchesDelivery()) throw new Error('连接已移交');
    SessionBinding.commit(this, { sessionProject: Object.freeze({ selection: binding.key, generation: binding.sel,
      imageProject: imageProject ? Object.freeze({ ...imageProject }) : null,
      roots: Object.freeze(roots.map(root => Object.freeze({ ...root }))) }),
      ...(agentDefinitions[binding.app]?.ui?.project?.sessionCwd ? { sessionCwd: roots[0]?.root || '' } : {}) });
    return roots;
  },
  projectRows(list) {
    const all = workspaces();
    return list.map(w => {
      const label = workspaceLabel(w, all);
      return { name: label.name, path: w.root, host: w.host || '', detail: label.detail || '' };
    });
  },
  projectMatches(roots, root, host = '') {
    if (host) return false;
    const target = fusionProject(root)?.id;
    return !!target && roots.some(project => !project.host && fusionProject(project.root)?.id === target);
  },
  async useProject(folder, newSession = false, threadId = '', _title = '', _window = '', { app = this.app } = {}) {
    readScope.getStore()?.throwIfAborted();
    const { real } = safeHomePath(folder);
    return this.attach({ id: app, project: { root: real }, newSession, threadId });
  },
  async newProject(parent, name, newSession = false) {
    const folder = createProjectFolder(parent, name);
    await this.useProject(folder, newSession);
  },
  async newProjectChat() {
    const roots = await this.currentRoots();
    if (!roots.length) return this.showProjects('');
    return this.useProject(roots[0].root, true);
  },
  projectReady(pending, chat) {
    this.emit({ t: 'projectReady', path: pending.root, name: path.basename(pending.root), newSession: pending.newSession, sessionSwitch: !!pending.threadId, sel: this.selectionKey(), chat });
    this.emit({ t: 'status', ok: true, msg: pending.newSession ? '已在所选项目新建会话' : pending.threadId ? '已切换会话' : `已打开 ${path.basename(pending.root)}` });
  },
  projectName() {
    const roots = this.sessionProject?.generation === this.sel ? this.sessionProject.roots : [];
    return path.posix.basename(normPath((agentDefinitions[this.app]?.ui?.project?.sessionCwd ? this.sessionCwd : roots[0]?.root) || ''));
  },
  async newChat() {
    return runAdapterMethod(this, 'newChat');
  }
};
