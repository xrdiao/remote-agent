  const cursorQueue = data => data?.capabilities.find(capability => typeof capability.saveEditedItemBackToQueue === 'function');
