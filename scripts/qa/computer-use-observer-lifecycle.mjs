// Passive capture failures must remain failures, while the next episode can
// restore the same application/profile without claiming an action for the model.
export async function captureDesktopEvidence({ screen, state, save }) {
  await screen();
  let observation;
  try { observation = { ...(await state()), windowAvailable: true }; }
  catch (error) {
    observation = { windowAvailable: false, observationError: String(error) };
  }
  await save(observation);
  return observation;
}

export async function recoverDesktopApplication(deps, beforeCase) {
  let reason;
  if (!deps.running()) reason = 'application-exited';
  else {
    try { await deps.probe(); return false; }
    catch (error) { reason = String(error); }
  }
  const record = { beforeCase, reason, started: new Date().toISOString(), status: 'started' };
  deps.record(record);
  try {
    await deps.stop();
    await deps.start();
    await deps.attach();
    await deps.observe();
    Object.assign(record, { status: 'restored', finished: new Date().toISOString() });
    deps.record(record);
    return true;
  } catch (error) {
    Object.assign(record, { status: 'failed', error: String(error) });
    deps.record(record);
    throw error;
  }
}
