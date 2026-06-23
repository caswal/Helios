//Per-device load bubbles. Breaks the single "home" node down into one live bubble per individual device declared in
//the HA Energy dashboard's "Monitor individual devices" section (parsed into `EnergyDefaults.deviceConsumption` by
//energy-prefs.ts).
//
//Each Energy device only declares a cumulative kWh meter (`stat_consumption`); the dashboard surfaces live WATTS, so
//for every device we resolve a sibling power sensor on the same HA device (or a user override) and read it straight
//from `hass.states`, exactly the way refreshGrid / refreshBattery read their live `stat_rate` slots. A device with no
//resolvable live-power sensor never gets a bubble, that is the "only devices with live watts" rule.
//
//The tree follows HA's `included_in_stat`: a device whose consumption is already counted inside another device hangs
//off that parent; roots hang off the home node. The card lays the resulting forest out beneath the home and draws a
//leader from each bubble to its parent bubble (or to home for roots).
//
//Like the other refresh* helpers this operates against a host object (the card) and writes back to the `@state`
//`_deviceBubbles` field so Lit re-renders when the live values move.

import { showDeviceBubbles, deviceBubbleThresholdW, deviceBubbleOverrides, type DeviceBubbleOverride } from '../helios-config';
import type { HeliosConfig } from '../helios-config';
import type { EnergyDefaults } from './energy-prefs';
import { pvNormalizeToWatts } from './pv';
import { callWSWithTimeout } from './ws-timeout';


//One device bubble as handed to the layout + render. `watts` is signed, SI-normalised to W; `parentKey` is the energy
//entity id of the nearest VISIBLE ancestor, or null when the bubble attaches directly to home. `depth` is the tree
//level (0 = root) so the layout can fan deeper devices further from home.
export interface DeviceBubble
{
    key:         string;        //device energy `stat_consumption` id, the stable identity key
    name:        string;        //display label (override > HA name > prettified entity id)
    powerEntity: string;        //resolved live-power sensor id
    watts:       number;        //live power, SI-normalised to W
    parentKey:   string | null; //nearest visible ancestor's key, or null = attaches to home
    depth:       number;        //tree depth, 0 = root
    colorIndex:  number;        //position in the HA Energy device list, the index HA colours the device by
    color?:      string;        //explicit per-device colour override from config, wins over the index palette
}


//Structural surface the host card exposes to this module. `_deviceBubbles` is written by refreshDevices.
export interface DeviceHost
{
    readonly hass:            any;
    readonly config:          HeliosConfig | undefined;
    readonly _energyDefaults: EnergyDefaults;
    _deviceBubbles:           DeviceBubble[];
    requestUpdate(): void;
}


//Session-scoped fallback entity-registry index, populated once via `config/entity_registry/list` when the live `hass`
//object does not already expose the `hass.entities` display map (older HA cores, or headless contexts). Maps entity id
//-> device id. Null until the first successful fetch; an in-flight guard stops duplicate WS calls.
let _wsEntityToDevice: Map<string, string> | null = null;
let _wsRegistryLoading = false;


//Registry index used for the entity -> device and device -> entities lookups behind power-sensor resolution.
interface RegistryIndex
{
    entityToDevice:   Map<string, string>;
    deviceToEntities: Map<string, string[]>;
}

//Cache the index built from the live `hass.entities` map, keyed by that map's object identity so it rebuilds for free
//when HA pushes a new registry snapshot (the frontend replaces the object on every registry change).
const _hassEntitiesIndexCache = new WeakMap<object, RegistryIndex>();


//Build a RegistryIndex from the live `hass.entities` display map (modern HA frontends). Each entry carries the owning
//`device_id`; we invert it into a device -> entities list so sibling lookups are O(1).
function indexFromHassEntities(entities: Record<string, any>): RegistryIndex
{
    const entityToDevice   = new Map<string, string>();
    const deviceToEntities  = new Map<string, string[]>();
    for (const entityId in entities)
    {
        const devId = entities[entityId]?.device_id;
        if (typeof devId !== 'string' || devId === '') { continue; }
        entityToDevice.set(entityId, devId);
        const list = deviceToEntities.get(devId);
        if (list) { list.push(entityId); }
        else      { deviceToEntities.set(devId, [entityId]); }
    }
    return { entityToDevice, deviceToEntities };
}


//Build a RegistryIndex from the WS-fetched fallback map (entity -> device). The reverse list is derived the same way.
function indexFromWsMap(map: Map<string, string>): RegistryIndex
{
    const deviceToEntities = new Map<string, string[]>();
    for (const [entityId, devId] of map)
    {
        const list = deviceToEntities.get(devId);
        if (list) { list.push(entityId); }
        else      { deviceToEntities.set(devId, [entityId]); }
    }
    return { entityToDevice: map, deviceToEntities };
}


//Synchronous registry view from a hass object: the live `hass.entities` display map when present (cached by its object
//identity so it rebuilds for free on a registry push), else the WS-fetched fallback map, else an empty index. Triggers
//no fetch, so it is safe for the editor and any read-only caller.
function indexForHass(hass: any): RegistryIndex
{
    const entities = hass?.entities;
    if (entities && typeof entities === 'object')
    {
        let idx = _hassEntitiesIndexCache.get(entities);
        if (!idx)
        {
            idx = indexFromHassEntities(entities);
            _hassEntitiesIndexCache.set(entities, idx);
        }
        return idx;
    }
    return _wsEntityToDevice ? indexFromWsMap(_wsEntityToDevice) : { entityToDevice: new Map(), deviceToEntities: new Map() };
}

//Resolve the registry index for a card render. Same view as indexForHass, but when no live `hass.entities` map exists
//it also kicks off (once) the WS fallback fetch so a later pass resolves bubbles against the loaded map.
function resolveRegistryIndex(host: DeviceHost): RegistryIndex
{
    if (!host.hass?.entities) { ensureWsRegistry(host); }
    return indexForHass(host.hass);
}


//Fetch the entity registry over the WS exactly once and cache it. Fire-and-forget: on success it requests a re-render
//so the next pass resolves bubbles against the freshly loaded map. Failures (RBAC, older core) leave the cache null and
//the feature stays dark, same graceful-degradation contract as the energy-prefs fetch.
function ensureWsRegistry(host: DeviceHost): void
{
    if (_wsEntityToDevice || _wsRegistryLoading || !host.hass?.callWS) { return; }
    _wsRegistryLoading = true;
    callWSWithTimeout<Array<{ entity_id?: string; device_id?: string | null }>>(host.hass, { type: 'config/entity_registry/list' })
        .then((rows) =>
        {
            const map = new Map<string, string>();
            if (Array.isArray(rows))
            {
                for (const row of rows)
                {
                    const eid   = row?.entity_id;
                    const devId = row?.device_id;
                    if (typeof eid === 'string' && typeof devId === 'string' && devId !== '')
                    {
                        map.set(eid, devId);
                    }
                }
            }
            _wsEntityToDevice = map;
            host.requestUpdate();
        })
        .catch(() => { /* leave cache null; feature degrades to no bubbles */ })
        .finally(() => { _wsRegistryLoading = false; });
}


//True when a live state object looks like a live-power sensor: HA `device_class: power` is the primary signal; a W/kW/
//MW unit is the fallback for integrations that omit the class. Energy (kWh) sensors are explicitly NOT power.
function isPowerSensor(stateObj: any): boolean
{
    if (!stateObj) { return false; }
    const dc = String(stateObj.attributes?.device_class ?? '').toLowerCase();
    if (dc === 'power') { return true; }
    if (dc === 'energy') { return false; }
    const unit = String(stateObj.attributes?.unit_of_measurement ?? '').toLowerCase();
    return unit === 'w' || unit === 'kw' || unit === 'mw';
}


//Metric / filler words stripped before name-matching an energy sensor to its power sibling, so the match keys on the
//device identity ("house", "backup", "data", "cabinet") rather than the shared "energy" / "power" suffix every sensor
//on the device carries.
const METRIC_WORDS = new Set([
    'energy', 'power', 'consumption', 'consumed', 'usage', 'used', 'kwh', 'wh', 'mwh', 'kw', 'mw', 'w',
    'daily', 'today', 'total', 'meter', 'net', 'import', 'export', 'reading', 'sensor', 'the', 'and',
]);

function objectId(entityId: string): string
{
    return entityId.includes('.') ? entityId.slice(entityId.indexOf('.') + 1) : entityId;
}

//Identity tokens of a name / entity id: lowercase words with the metric / filler vocabulary removed.
function identityTokens(s: string | undefined): string[]
{
    return String(s ?? '')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length > 1 && !METRIC_WORDS.has(t));
}

//Pick the live-power sibling that best identifies a device's energy sensor. Among the power sensors on the same HA
//device, score each by how many identity tokens it shares with the energy entity id + the device name (so two devices
//on one inverter, `house_load_energy` and `backup_load_energy`, resolve to `house_load_power` and `backup_load_power`
//instead of both grabbing whichever happened to be first). An explicit `device_class: power` is a mild tiebreak.
//Returns null when the device has no power sibling at all.
function pickPowerSibling(states: any, index: RegistryIndex, energyEntity: string, deviceName?: string): string | null
{
    const devId = index.entityToDevice.get(energyEntity);
    if (!devId) { return null; }
    const candidates = (index.deviceToEntities.get(devId) ?? [])
        .filter((id) => id !== energyEntity && isPowerSensor(states?.[id]));
    if (candidates.length === 0) { return null; }
    if (candidates.length === 1) { return candidates[0]; }

    const refTokens = new Set<string>([...identityTokens(objectId(energyEntity)), ...identityTokens(deviceName)]);
    let best = candidates[0];
    let bestScore = -1;
    for (const id of candidates)
    {
        const candTokens = [...identityTokens(objectId(id)), ...identityTokens(states?.[id]?.attributes?.friendly_name)];
        let score = 0;
        for (const t of candTokens) { if (refTokens.has(t)) { score += 1; } }
        if (String(states?.[id]?.attributes?.device_class ?? '').toLowerCase() === 'power') { score += 0.25; }
        if (score > bestScore) { bestScore = score; best = id; }
    }
    return best;
}

//Public resolver for the editor: given hass + a device's energy entity (+ optional manual override + the device's own
//`stat_rate` from HA Energy), return the live-power sensor that would back its bubble, or null when none can be found.
//Same precedence as the card: explicit pin > the device's declared `stat_rate` > a registry sibling guess. Uses the
//synchronous registry view (no WS fetch is triggered here, the editor host always carries `hass.entities`).
export function resolveDevicePowerEntity(hass: any, energyEntity: string, overridePowerEntity?: string, deviceName?: string, statRate?: string): string | null
{
    if (overridePowerEntity) { return overridePowerEntity; }
    if (statRate)            { return statRate; }
    return pickPowerSibling(hass?.states, indexForHass(hass), energyEntity, deviceName);
}


//Read live signed watts off a resolved power entity, SI-normalised to W. Returns null for missing / non-numeric /
//unavailable states so the caller can drop the bubble. A unit-less numeric state is assumed to be watts (power sensors
//without a declared unit are reported in W).
function readWatts(host: DeviceHost, powerEntity: string): number | null
{
    const stateObj = host.hass?.states?.[powerEntity];
    if (!stateObj) { return null; }
    const raw = stateObj.state;
    if (raw === null || raw === undefined || raw === '' || raw === 'unknown' || raw === 'unavailable')
    {
        return null;
    }
    const num = typeof raw === 'number' ? raw : parseFloat(String(raw).replace(',', '.'));
    if (!Number.isFinite(num)) { return null; }
    const unit = String(stateObj.attributes?.unit_of_measurement ?? '').trim();
    //pvNormalizeToWatts returns 0 for an unrecognised unit; treat the empty-unit case as already-watts instead of zeroing.
    return unit === '' ? num : pvNormalizeToWatts(num, unit);
}


//Derive a display label: explicit override > HA-declared device name > the friendly_name of the power entity > a
//prettified tail of the energy entity id.
function deviceLabel(host: DeviceHost, energyEntity: string, haName: string | undefined, powerEntity: string, override?: DeviceBubbleOverride): string
{
    if (override?.name) { return override.name; }
    if (haName && haName.trim() !== '') { return haName.trim(); }
    const friendly = host.hass?.states?.[powerEntity]?.attributes?.friendly_name;
    if (typeof friendly === 'string' && friendly.trim() !== '') { return friendly.trim(); }
    const tail = energyEntity.includes('.') ? energyEntity.slice(energyEntity.indexOf('.') + 1) : energyEntity;
    return tail.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}


//A device after live-power resolution, before tree wiring + visibility filtering.
interface ResolvedDevice
{
    key:            string;
    name:           string;
    powerEntity:    string;
    watts:          number | null;
    includedInStat: string | undefined;
    visible:        boolean;   //has live watts, not user-hidden, |watts| >= threshold
    colorIndex:     number;    //position in the HA Energy device list (HA's colour index)
    color?:         string;    //explicit colour override from config
}


//Walk the `included_in_stat` chain from a device up to the nearest VISIBLE ancestor, returning its key (or null when the
//chain reaches a root / a missing parent / a cycle, meaning the bubble attaches to home). `byKey` is the full resolved
//set keyed by energy entity id.
function nearestVisibleAncestor(start: ResolvedDevice, byKey: Map<string, ResolvedDevice>): string | null
{
    const seen = new Set<string>([start.key]);
    let parentKey = start.includedInStat;
    while (parentKey)
    {
        if (seen.has(parentKey)) { return null; }  //cycle guard
        seen.add(parentKey);
        const parent = byKey.get(parentKey);
        if (!parent) { return null; }              //parent not a tracked device -> attach to home
        if (parent.visible) { return parent.key; } //found a rendered ancestor
        parentKey = parent.includedInStat;         //skip the hidden parent, keep climbing
    }
    return null;
}


//Compute a bubble's depth as the number of visible ancestors between it and home. Roots (parentKey null) are depth 0.
function depthOf(parentKey: string | null, bubbleByKey: Map<string, DeviceBubble>): number
{
    let depth     = 0;
    let cursor    = parentKey;
    const guard   = new Set<string>();
    while (cursor && !guard.has(cursor))
    {
        guard.add(cursor);
        depth += 1;
        cursor = bubbleByKey.get(cursor)?.parentKey ?? null;
    }
    return depth;
}


//Main refresh: resolve every individual device to a live-power bubble, build the visible tree, and write the flat,
//deterministically-ordered bubble list back to the host. No-ops to an empty list when the feature is disabled or no
//individual devices are configured, so the registry / power resolution work only runs on opt-in installs.
export function refreshDevices(host: DeviceHost): void
{
    if (!showDeviceBubbles(host.config))
    {
        if (host._deviceBubbles.length > 0) { host._deviceBubbles = []; host.requestUpdate(); }
        return;
    }
    const devices = host._energyDefaults?.deviceConsumption ?? [];
    if (devices.length === 0)
    {
        if (host._deviceBubbles.length > 0) { host._deviceBubbles = []; host.requestUpdate(); }
        return;
    }

    const overrides = deviceBubbleOverrides(host.config);
    const threshold = deviceBubbleThresholdW(host.config);
    const index     = resolveRegistryIndex(host);

    //Phase 1: resolve each device's live-power sensor + value, decide per-device visibility. A given power sensor backs
    //at most ONE bubble: user overrides reserve their sensor first, then auto-resolved devices claim theirs, and any
    //auto-resolution that lands on an already-claimed sensor is dropped rather than rendered as a duplicate-value
    //bubble (the House Load / Backup Load collision when two energy meters sit on one inverter).
    const usedPower = new Set<string>();
    for (const dev of devices)
    {
        const ov = overrides.get(dev.statConsumption);
        if (ov?.powerEntity) { usedPower.add(ov.powerEntity); }
    }
    //Colour index = the device's position in the HA Energy device list, which is exactly the index HA's energy graphs
    //(device-detail / Sankey) colour each device by. Captured here so the bubble lands on the same colour downstream.
    const colorIndexByKey = new Map<string, number>();
    devices.forEach((dev, i) => colorIndexByKey.set(dev.statConsumption, i));
    const resolved: ResolvedDevice[] = [];
    const byKey = new Map<string, ResolvedDevice>();
    for (const dev of devices)
    {
        const key      = dev.statConsumption;
        const override = overrides.get(key);
        let powerEntity: string | null;
        if (override?.powerEntity)
        {
            powerEntity = override.powerEntity;       //explicit user pin always wins
        }
        else if (dev.statRate)
        {
            powerEntity = dev.statRate;               //the device's own live-power sensor, straight from HA Energy
        }
        else
        {
            //No declared power sensor: fall back to a registry sibling guess, deduped so two devices on one HA device
            //can't both grab the same sibling and render identical values.
            powerEntity = pickPowerSibling(host.hass?.states, index, key, dev.name);
            if (powerEntity && usedPower.has(powerEntity)) { continue; }
            if (powerEntity) { usedPower.add(powerEntity); }
        }
        if (!powerEntity) { continue; }  //no live watts -> no bubble (the core rule)

        const watts   = readWatts(host, powerEntity);
        const name    = deviceLabel(host, key, dev.name, powerEntity, override);
        const hidden  = override?.hidden === true;
        const visible = !hidden && watts !== null && Math.abs(watts) >= threshold;
        const rd: ResolvedDevice = {
            key, name, powerEntity, watts, includedInStat: dev.includedInStat, visible,
            colorIndex: colorIndexByKey.get(key) ?? 0,
            color:      override?.color,
        };
        resolved.push(rd);
        byKey.set(key, rd);
    }

    //Phase 2: wire visible devices into the tree (nearest visible ancestor) and emit bubbles.
    const bubbleByKey = new Map<string, DeviceBubble>();
    for (const rd of resolved)
    {
        if (!rd.visible || rd.watts === null) { continue; }
        const parentKey = nearestVisibleAncestor(rd, byKey);
        const bubble: DeviceBubble = {
            key: rd.key, name: rd.name, powerEntity: rd.powerEntity, watts: rd.watts, parentKey, depth: 0,
            colorIndex: rd.colorIndex, color: rd.color,
        };
        bubbleByKey.set(rd.key, bubble);
    }
    //Depth needs the full parent wiring in place first, then a deterministic order: shallow first, then heaviest load,
    //then key, so the layout fan is stable frame-to-frame and the biggest consumers anchor the cluster.
    const bubbles = Array.from(bubbleByKey.values());
    for (const b of bubbles) { b.depth = depthOf(b.parentKey, bubbleByKey); }
    bubbles.sort((a, b) =>
        a.depth !== b.depth      ? a.depth - b.depth
      : Math.abs(b.watts) !== Math.abs(a.watts) ? Math.abs(b.watts) - Math.abs(a.watts)
      : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

    if (!sameBubbles(host._deviceBubbles, bubbles))
    {
        host._deviceBubbles = bubbles;
        host.requestUpdate();
    }
}


//A bubble with its resolved screen position + its parent's screen position (or the home anchor for roots), ready for
//the card to draw the pill and the leader.
export interface PositionedDeviceBubble extends DeviceBubble
{
    x:        number;
    y:        number;
    parentX:  number;  //leader target (parent bubble centre, or home anchor for roots)
    parentY:  number;
}


//Lay the device forest out as a tidy top-down tree beneath the home pill, clear of the upper cluster (PV above,
//battery right, grid left). Each depth level is its own horizontal row going down; every node gets its own column slot
//(post-order: a leaf takes the next free column, an internal node centres over its children), so wide pills never
//overlap and parents sit directly above their children for clean L-leaders. The whole block is centred under the home
//x, and column / row sizes scale with the engine's chip-cluster ramp so the tree breathes on large canvases in
//lockstep with the other chips. `bubbles` must already carry the resolved tree (`parentKey` + `depth`) from
//refreshDevices, ordered parent-before-child within each level.
export function layoutDeviceBubbles(anchor: { x: number; y: number }, scale: number, bubbles: DeviceBubble[]): PositionedDeviceBubble[]
{
    if (bubbles.length === 0) { return []; }

    //COL is the per-leaf horizontal slot, sized past the widest pill so neighbours clear each other; LEVEL_GAP is the
    //vertical step per depth (> pill height, so rows never touch); DROP lifts the first row off the home pill.
    const COL       = 138 * scale;
    const LEVEL_GAP = 52 * scale;
    const DROP      = 60 * scale;

    //children[parentKey || '\0ROOT'] -> child bubbles, preserving the incoming (sorted) order.
    const ROOT = ' ROOT';
    const children = new Map<string, DeviceBubble[]>();
    for (const b of bubbles)
    {
        const pk = b.parentKey ?? ROOT;
        const list = children.get(pk);
        if (list) { list.push(b); }
        else      { children.set(pk, [b]); }
    }

    //Post-order column assignment: a leaf consumes the next free column; a parent centres over its children's columns.
    const slot = new Map<string, number>();
    let nextLeaf = 0;
    const assign = (node: DeviceBubble): number =>
    {
        const kids = children.get(node.key) ?? [];
        if (kids.length === 0)
        {
            const s = nextLeaf;
            nextLeaf += 1;
            slot.set(node.key, s);
            return s;
        }
        let sum = 0;
        for (const k of kids) { sum += assign(k); }
        const c = sum / kids.length;
        slot.set(node.key, c);
        return c;
    };
    const roots = children.get(ROOT) ?? [];
    for (const r of roots) { assign(r); }

    //Centre the occupied columns [0 .. nextLeaf-1] under the home x; row y steps down one LEVEL_GAP per tree depth.
    const half = (nextLeaf - 1) / 2;
    const px = new Map<string, number>();
    const py = new Map<string, number>();
    for (const b of bubbles)
    {
        px.set(b.key, anchor.x + ((slot.get(b.key) ?? 0) - half) * COL);
        py.set(b.key, anchor.y + DROP + b.depth * LEVEL_GAP);
    }

    return bubbles.map(b => ({
        ...b,
        x:       px.get(b.key)!,
        y:       py.get(b.key)!,
        parentX: b.parentKey ? (px.get(b.parentKey) ?? anchor.x) : anchor.x,
        parentY: b.parentKey ? (py.get(b.parentKey) ?? anchor.y) : anchor.y,
    }));
}


//Cheap structural equality so a tick that produced identical bubbles (same set, same rounded watts, same parentage)
//does not churn `@state` and re-render. Watts compared at 1 W granularity, finer movement isn't visible on the pill.
function sameBubbles(a: DeviceBubble[], b: DeviceBubble[]): boolean
{
    if (a.length !== b.length) { return false; }
    for (let i = 0; i < a.length; i++)
    {
        const x = a[i], y = b[i];
        if (x.key !== y.key || x.parentKey !== y.parentKey || x.depth !== y.depth || x.name !== y.name
            || x.colorIndex !== y.colorIndex || x.color !== y.color
            || Math.round(x.watts) !== Math.round(y.watts))
        {
            return false;
        }
    }
    return true;
}
