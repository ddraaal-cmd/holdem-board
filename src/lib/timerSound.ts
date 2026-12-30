/**
 * Legacy entrypoint retained as a thin re-export so all timer beeps route through
 * the unified global sound engine (`pocket_arena_sound_enabled`).
 */
export { playTimerWarningBeep } from '../utils/soundEngine';
