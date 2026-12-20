import { existsSync, readFileSync, writeFileSync } from 'fs';

/**
 * Self-healing for the Divoom Time Gate, mirroring pixoo-wall's recovery:
 * the Time Gate's Wi-Fi firmware does not rejoin the network after a drop
 * (seen 2026-12-16 and 2026-12-19), so after a sustained run of connection
 * failures we power-cycle its smart plug through Home Assistant.
 *
 * State lives in a file because index.ts runs once per iteration and exits.
 */

const HA_URL = process.env.HOME_ASSISTANT_URL;
const HA_TOKEN = process.env.HOME_ASSISTANT_TOKEN;
const PLUG_ENTITY_ID = process.env.DIVOOM_PLUG_ENTITY_ID;
const THRESHOLD_MS = Number(process.env.POWER_CYCLE_THRESHOLD_MINUTES ?? 5) * 60 * 1000;
const COOLDOWN_MS = Number(process.env.POWER_CYCLE_COOLDOWN_MINUTES ?? 10) * 60 * 1000;
const STATE_FILE = process.env.POWER_CYCLE_STATE_FILE ?? '/tmp/divoom-time-gate-failure-state.json';

interface FailureState {
  firstFailureTime: number | null;
  lastPowerCycleTime: number | null;
}

const loadState = (): FailureState => {
  try {
    if (existsSync(STATE_FILE)) {
      const data = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      return {
        firstFailureTime: data.firstFailureTime ?? null,
        lastPowerCycleTime: data.lastPowerCycleTime ?? null,
      };
    }
  } catch {
    // corrupt state file: start fresh
  }
  return { firstFailureTime: null, lastPowerCycleTime: null };
};

const saveState = (state: FailureState): void => {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state));
  } catch (err) {
    console.error('Could not persist failure state:', err);
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const haFetch = (path: string, init?: RequestInit) =>
  fetch(`${HA_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${HA_TOKEN}`,
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    signal: AbortSignal.timeout(10000),
  });

/** Call after a successful Divoom round-trip. */
export const recordDivoomSuccess = (): void => {
  const state = loadState();
  if (state.firstFailureTime !== null) {
    console.log('Divoom reachable again - clearing failure tracking');
    saveState({ ...state, firstFailureTime: null });
  }
};

/**
 * Call after a Divoom connection failure. Power-cycles the plug once failures
 * have persisted past the threshold (and the cooldown since the last cycle has
 * elapsed). Returns true if a power cycle was issued.
 */
export const recordDivoomFailure = async (): Promise<boolean> => {
  const now = Date.now();
  const state = loadState();

  if (state.firstFailureTime === null) {
    state.firstFailureTime = now;
    saveState(state);
    console.log(
      `First Divoom failure recorded - will power cycle after ${THRESHOLD_MS / 60000} min of failures`
    );
    return false;
  }

  const failingFor = now - state.firstFailureTime;
  console.log(`Divoom failures ongoing for ${Math.round(failingFor / 1000)}s`);
  if (failingFor < THRESHOLD_MS) return false;

  if (!PLUG_ENTITY_ID) {
    console.log('DIVOOM_PLUG_ENTITY_ID not set - cannot power cycle, leaving it to the humans');
    return false;
  }
  if (state.lastPowerCycleTime !== null && now - state.lastPowerCycleTime < COOLDOWN_MS) {
    console.log(
      `Last power cycle was ${Math.round((now - state.lastPowerCycleTime) / 1000)}s ago - waiting out the ${COOLDOWN_MS / 60000} min cooldown`
    );
    return false;
  }

  // Don't claim a power cycle happened when the plug itself is off the network.
  try {
    const res = await haFetch(`/api/states/${PLUG_ENTITY_ID}`);
    if (!res.ok) {
      console.error(`Plug ${PLUG_ENTITY_ID} lookup failed: HTTP ${res.status} - not power cycling`);
      return false;
    }
    const plug = (await res.json()) as { state?: string };
    if (plug.state === 'unavailable' || plug.state === 'unknown') {
      console.error(
        `Plug ${PLUG_ENTITY_ID} is ${plug.state} in Home Assistant - not power cycling`
      );
      return false;
    }
  } catch (err) {
    console.error('Home Assistant unreachable - not power cycling:', err);
    return false;
  }

  console.log(
    `Power cycling Time Gate via ${PLUG_ENTITY_ID} (${Math.round(failingFor / 60000)} min of failures)...`
  );
  try {
    const off = await haFetch('/api/services/switch/turn_off', {
      method: 'POST',
      body: JSON.stringify({ entity_id: PLUG_ENTITY_ID }),
    });
    if (!off.ok) throw new Error(`turn_off HTTP ${off.status}`);
    await sleep(5000);
    const on = await haFetch('/api/services/switch/turn_on', {
      method: 'POST',
      body: JSON.stringify({ entity_id: PLUG_ENTITY_ID }),
    });
    if (!on.ok) throw new Error(`turn_on HTTP ${on.status}`);
    saveState({ firstFailureTime: null, lastPowerCycleTime: Date.now() });
    console.log('Power cycle complete - Time Gate should rejoin Wi-Fi within ~1 min');
    return true;
  } catch (err) {
    console.error('Failed to power cycle Time Gate:', err);
    return false;
  }
};
