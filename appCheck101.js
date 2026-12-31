'use strict';

/** Off keeps existing installations working. Enforce is an explicit deployment decision. */
function createAppCheckVerifier101({store, mode = 'off', metric = () => {}}) {
  if (!['off', 'monitor', 'enforce'].includes(mode)) throw new Error('APP_CHECK_MODE must be off, monitor or enforce');
  async function verify(token) {
    if (mode === 'off') return true;
    try {
      if (typeof token !== 'string' || token.length === 0 || token.length > 7000 || !store?.verifyAppCheck) throw new Error('unavailable');
      await store.verifyAppCheck(token);
      metric('app_check_valid'); return true;
    } catch (_) {
      metric('app_check_invalid');
      if (mode === 'enforce') throw new Error('App Check no disponible o no válido');
      return false;
    }
  }
  return {verify, mode, configured:mode === 'off' || !!store?.verifyAppCheck};
}

module.exports = {createAppCheckVerifier101};
