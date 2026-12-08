  // Renderer extensions may be absent when their driver is disabled or removed.
  const tabbedSurface = (...args) => typeof devinSurface === 'function' ? devinSurface(...args) : null;
  const tabbedTranscript = (...args) => typeof devinLog === 'function' ? devinLog(...args) : null;
  const tabbedModeChip = (...args) => typeof devinModeChip === 'function' ? devinModeChip(...args) : null;
  const editorSessionServices = (...args) => typeof cursorSessionServices === 'function' ? cursorSessionServices(...args) : null;
  const editorPickerProps = (...args) => typeof cursorPickerProps === 'function' ? cursorPickerProps(...args) : null;
  const editorBubbleTimes = (...args) => typeof cursorBubbleTimes === 'function' ? cursorBubbleTimes(...args) : null;
  const legacyQueueRows = (...args) => typeof queued === 'function' ? queued(...args) : [];
  const editorToolItems = (element, fallback) => typeof cursorToolItems === 'function' ? cursorToolItems(element) : [fallback];
