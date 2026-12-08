import { agentDefinitions } from './definitions.mjs';

const profiles = Object.values(agentDefinitions).filter(entry => entry.platform?.workspaceStorage)
  .sort((a, b) => a.platform.workspaceOrder - b.platform.workspaceOrder);
export const workspaceStorageApps = profiles.map(entry => entry.platform.workspaceStorage);
export const platformDriver = app => agentDefinitions[app]?.platform
  ?? profiles.find(entry => entry.platform.workspaceStorage === app)?.platform;
export const desktopEditorApp = (app, windows) => windows ? platformDriver(app)?.windowsEditor ?? app : app;
