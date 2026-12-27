export function createFakeModel(scriptedReplies) {
  if (!Array.isArray(scriptedReplies)) {
    throw new TypeError("scriptedReplies must be an array");
  }

  // Keep a private copy so external changes cannot affect the script.
  const replies = structuredClone(scriptedReplies);
  let callCount = 0;

  const callModel = async ({ history, tools } = {}) => {
    const currentCall = callCount;
    callCount++;

    if (currentCall >= replies.length) {
      throw new Error(
        `Fake model ran out of scripted replies after ${currentCall} calls`
      );
    }

    // Return a copy so the caller cannot mutate the original response.
    return structuredClone(replies[currentCall]);
  };

  Object.defineProperty(callModel, "callCount", {
    get: () => callCount,
  });

  return callModel;
}