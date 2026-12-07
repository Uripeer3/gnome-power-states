// SPDX-License-Identifier: GPL-3.0-or-later
// Unit tests for lib/policyEngine.js runnable directly with: gjs -m tests/policyEngine.test.js

import {
    UPOWER_DEVICE_STATE,
    UPOWER_WARNING,
    detectPolicyConflicts,
    isPowerReadingComplete,
    isSleepAction,
    resolveLidDecision,
    resolvePowerSource,
    resolvePowerState,
    resolveProfileTransition,
    resolveSleepAction,
    shouldTriggerClosedLidActionOnTransition,
    shouldTriggerClosedLidActionOnUndock,
} from '../lib/policyEngine.js';

let passed = 0;
let failed = 0;

function assertEqual(actual, expected, label) {
    if (actual === expected) {
        passed++;
        return;
    }
    failed++;
    console.error(`FAIL [${label}]: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function test(name, fn) {
    try {
        fn();
    } catch (e) {
        failed++;
        console.error(`FAIL [${name}]: threw ${e.message}`);
    }
}

// 1. Power state resolution
test('resolvePowerState: AC always resolves to ac even if percentage is low', () => {
    assertEqual(
        resolvePowerState(
            { onBattery: false, warningLevel: UPOWER_WARNING.LOW, percentage: 10 },
            { lowBatteryMode: 'upower' }
        ),
        'ac',
        'ac overrides warning level'
    );
    assertEqual(
        resolvePowerState(
            { onBattery: false, warningLevel: UPOWER_WARNING.NONE, percentage: 10 },
            { lowBatteryMode: 'percentage', lowBatteryPercentage: 20 }
        ),
        'ac',
        'ac overrides percentage'
    );
});

test('resolvePowerState: UPower warning levels', () => {
    assertEqual(
        resolvePowerState({ onBattery: true, warningLevel: UPOWER_WARNING.NONE, percentage: 50 }),
        'battery',
        'normal battery'
    );
    assertEqual(
        resolvePowerState({ onBattery: true, warningLevel: UPOWER_WARNING.LOW, percentage: 19 }),
        'low-battery',
        'upower low warning'
    );
    assertEqual(
        resolvePowerState({ onBattery: true, warningLevel: UPOWER_WARNING.CRITICAL, percentage: 5 }),
        'low-battery',
        'upower critical warning'
    );
});

test('resolvePowerState: custom percentage trigger', () => {
    const cfg = { lowBatteryMode: 'percentage', lowBatteryPercentage: 25 };
    assertEqual(
        resolvePowerState({ onBattery: true, warningLevel: UPOWER_WARNING.NONE, percentage: 26 }, cfg),
        'battery',
        'above threshold'
    );
    assertEqual(
        resolvePowerState({ onBattery: true, warningLevel: UPOWER_WARNING.NONE, percentage: 25 }, cfg),
        'low-battery',
        'at threshold'
    );
});

test('isPowerReadingComplete: AC resolves independently; battery requires trigger input', () => {
    assertEqual(isPowerReadingComplete({ known: false, onBattery: false }), false, 'unknown reading deferred');
    assertEqual(
        isPowerReadingComplete({
            known: true,
            onBattery: false,
            warningLevelKnown: false,
            percentageKnown: false,
        }),
        true,
        'AC resolves even without DisplayDevice'
    );
    assertEqual(
        isPowerReadingComplete(
            { known: true, onBattery: true, warningLevelKnown: false, percentageKnown: false },
            { lowBatteryMode: 'upower' }
        ),
        false,
        'partial battery reading deferred in upower mode'
    );
    assertEqual(
        isPowerReadingComplete(
            { known: true, onBattery: true, warningLevelKnown: false, percentageKnown: false },
            { lowBatteryMode: 'percentage' }
        ),
        false,
        'partial battery reading deferred in percentage mode'
    );
    assertEqual(
        isPowerReadingComplete(
            {
                known: true,
                onBattery: true,
                warningLevelKnown: true,
                warningLevel: UPOWER_WARNING.LOW,
                percentageKnown: false,
            },
            { lowBatteryMode: 'upower' }
        ),
        true,
        'complete upower battery reading accepted'
    );
    assertEqual(
        isPowerReadingComplete(
            {
                known: true,
                onBattery: true,
                warningLevelKnown: false,
                percentageKnown: true,
                percentage: 15,
            },
            { lowBatteryMode: 'percentage' }
        ),
        true,
        'complete percentage battery reading accepted'
    );
});

// 2. Profile transition & manual override respect (transition defaults, not hard locks!)
test('resolveProfileTransition: respects temporary Quick Settings manual override', () => {
    const res = resolveProfileTransition({
        powerState: 'battery',
        lastPolicyState: 'battery',
        activeProfile: 'performance',
        manualOverrideActive: true,
        stateConfig: { powerProfile: 'balanced' },
    });
    assertEqual(res.shouldApply, false, 'manual override kept');
    assertEqual(res.reason, 'manual-override-preserved', 'reason matches');
});

test('resolveProfileTransition: applies configured default on physical state change', () => {
    const res = resolveProfileTransition({
        powerState: 'ac',
        lastPolicyState: 'battery',
        activeProfile: 'balanced',
        manualOverrideActive: true,
        stateConfig: { powerProfile: 'performance' },
    });
    assertEqual(res.shouldApply, true, 'applies on transition');
    assertEqual(res.targetProfile, 'performance', 'target is performance');
});

test('resolveProfileTransition: Leave Unchanged never writes profile', () => {
    const res = resolveProfileTransition({
        powerState: 'ac',
        lastPolicyState: 'battery',
        activeProfile: 'balanced',
        manualOverrideActive: false,
        stateConfig: { powerProfile: 'unchanged' },
    });
    assertEqual(res.shouldApply, false, 'leave unchanged skipped');
    assertEqual(res.reason, 'leave-unchanged', 'reason matches');
});

// 3. Lid-close decisions & external monitor clamshell protection
test('resolveLidDecision: suspend acquires inhibitor and resolves sleep mode', () => {
    const d = resolveLidDecision({
        stateConfig: { lidAction: 'suspend', lidIgnoreExternalMonitor: false },
        externalMonitorConnected: false,
    });
    assertEqual(d.needsInhibitor, true, 'inhibitor held for managed policy');
    assertEqual(d.actionOnClose, 'suspend', 'suspends on close');
});

test('resolveLidDecision: Do Nothing holds inhibitor and takes no action', () => {
    const d = resolveLidDecision({
        stateConfig: { lidAction: 'nothing', lidIgnoreExternalMonitor: false },
        externalMonitorConnected: false,
    });
    assertEqual(d.needsInhibitor, true, 'inhibitor required');
    assertEqual(d.actionOnClose, 'nothing', 'stays awake');
});

test('resolveLidDecision: clamshell protection with external monitor', () => {
    const dockedSafe = resolveLidDecision({
        stateConfig: { lidAction: 'suspend', lidIgnoreExternalMonitor: false },
        externalMonitorConnected: true,
    });
    assertEqual(dockedSafe.blockedByExternalMonitor, true, 'blocked by external monitor');
    assertEqual(dockedSafe.actionOnClose, 'nothing', 'stays awake when docked');

    const dockedForce = resolveLidDecision({
        stateConfig: { lidAction: 'suspend', lidIgnoreExternalMonitor: true },
        externalMonitorConnected: true,
        sleepMode: 'suspend-then-hibernate',
        capabilities: { canSuspendThenHibernate: true },
    });
    assertEqual(dockedForce.blockedByExternalMonitor, false, 'forced when ignoreExternal=true');
    assertEqual(dockedForce.actionOnClose, 'suspend-then-hibernate', 'honors global sleep mode');
});

test('resolveLidDecision: hibernate falls back to suspend when unsupported', () => {
    const d = resolveLidDecision({
        stateConfig: { lidAction: 'hibernate', lidIgnoreExternalMonitor: false },
        externalMonitorConnected: false,
        sleepMode: 'suspend',
        capabilities: { canHibernate: false, canSuspend: true },
    });
    assertEqual(d.actionOnClose, 'suspend', 'falls back cleanly');
});

test('resolveLidDecision: returns sleep-unsupported and no inhibitor even when external monitor is connected', () => {
    const d = resolveLidDecision({
        stateConfig: { lidAction: 'suspend', lidIgnoreExternalMonitor: false },
        externalMonitorConnected: true,
        sleepMode: 'suspend',
        capabilities: {
            canSuspend: false,
            canHibernate: false,
            canHybridSleep: false,
            canSuspendThenHibernate: false,
        },
    });
    assertEqual(d.needsInhibitor, false, 'does not acquire inhibitor when sleep unavailable');
    assertEqual(d.actionOnClose, 'nothing', 'does not fabricate suspend action');
    assertEqual(d.reason, 'sleep-unsupported', 'reports sleep-unsupported ahead of clamshell');
});

// 4. Unplug-while-closed escalation
test('shouldTriggerClosedLidActionOnTransition: only escalates on stricter power state', () => {
    const suspendDecision = { actionOnClose: 'suspend' };

    const unplug = shouldTriggerClosedLidActionOnTransition({
        lidClosed: true,
        previousState: 'ac',
        nextState: 'battery',
        nextLidDecision: suspendDecision,
    });
    assertEqual(unplug.shouldTrigger, true, 'AC -> battery while closed triggers');

    const plugIn = shouldTriggerClosedLidActionOnTransition({
        lidClosed: true,
        previousState: 'battery',
        nextState: 'ac',
        nextLidDecision: suspendDecision,
    });
    assertEqual(plugIn.shouldTrigger, false, 'battery -> AC does not escalate');

    const openLid = shouldTriggerClosedLidActionOnTransition({
        lidClosed: false,
        previousState: 'ac',
        nextState: 'battery',
        nextLidDecision: suspendDecision,
    });
    assertEqual(openLid.shouldTrigger, false, 'open lid does not trigger');
});

test('shouldTriggerClosedLidActionOnUndock: never triggers on AC or display-only disconnect; triggers only on deferred undock', () => {
    const acMonitorOnly = shouldTriggerClosedLidActionOnUndock({
        lidClosed: true,
        powerState: 'ac',
        stateConfig: { lidAction: 'suspend', lidIgnoreExternalMonitor: false },
        deferredUndockGrace: true,
    });
    assertEqual(acMonitorOnly.shouldTrigger, false, 'disconnecting monitor on AC never triggers suspend');

    const batteryDisplayOnly = shouldTriggerClosedLidActionOnUndock({
        lidClosed: true,
        powerState: 'battery',
        stateConfig: { lidAction: 'suspend', lidIgnoreExternalMonitor: false },
        deferredUndockGrace: false,
    });
    assertEqual(batteryDisplayOnly.shouldTrigger, false, 'display-only disconnect without power loss never triggers');

    const unblockedPolicy = shouldTriggerClosedLidActionOnUndock({
        lidClosed: true,
        powerState: 'battery',
        stateConfig: { lidAction: 'suspend', lidIgnoreExternalMonitor: true },
        deferredUndockGrace: true,
    });
    assertEqual(unblockedPolicy.shouldTrigger, false, 'policy not suppressed by monitor does not replay on undock');

    const validUndock = shouldTriggerClosedLidActionOnUndock({
        lidClosed: true,
        powerState: 'battery',
        stateConfig: { lidAction: 'suspend', lidIgnoreExternalMonitor: false },
        deferredUndockGrace: true,
    });
    assertEqual(validUndock.shouldTrigger, true, 'deferred on-battery undock unblocking suspend triggers grace action');
});

// 5. Sleep mode capability fallback
test('resolveSleepAction: falls back to suspend when hybrid/s2h unsupported', () => {
    assertEqual(
        resolveSleepAction('suspend-then-hibernate', { canSuspendThenHibernate: false }),
        'suspend',
        's2h fallback'
    );
    assertEqual(
        resolveSleepAction('hybrid-sleep', { canHybridSleep: true }),
        'hybrid-sleep',
        'hybrid supported'
    );
    assertEqual(
        resolveSleepAction('suspend', {
            canSuspend: false,
            canHybridSleep: true,
            canSuspendThenHibernate: false,
        }),
        'hybrid-sleep',
        'falls back to sole supported sleep mode when plain suspend is unavailable'
    );
});

// 6. Conflict detection guardrails
test('detectPolicyConflicts: flags blank >= suspend and battery lid nothing', () => {
    const conflicts = detectPolicyConflicts(
        'battery',
        {
            lidAction: 'nothing',
            idleAction: 'suspend',
            idleTimeout: 600,
            screenBlank: 900,
        },
        { sleepMode: 'suspend' },
        { canHibernate: false }
    );
    const codes = conflicts.map(c => c.code);
    assertEqual(codes.includes('blank-after-suspend'), true, 'flags blank-after-suspend');
    assertEqual(codes.includes('battery-lid-nothing'), true, 'flags battery-lid-nothing');

    const subMinute = detectPolicyConflicts(
        'ac',
        {
            lidAction: 'suspend',
            idleAction: 'suspend',
            idleTimeout: 30,
            screenBlank: 60,
        },
        { sleepMode: 'suspend' },
        { canHibernate: true }
    );
    assertEqual(
        subMinute[0]?.message.includes('30 s'),
        true,
        'sub-minute Automatic Suspend duration formats in seconds instead of 0/1 min'
    );
});

// 7. Shared power-source resolution (stuck USB-C PD vs Mains AC)
test('resolvePowerSource: reconciles stuck UCSI adapter with DisplayDevice.State', () => {
    const stuckUcsi = resolvePowerSource({
        linePowerDevices: [
            { path: '/org/freedesktop/UPower/devices/line_power_AC', online: false },
            {
                path: '/org/freedesktop/UPower/devices/line_power_ucsi_source_psy_USBC000o002',
                online: true,
            },
        ],
        rootOnBattery: false,
        displayState: UPOWER_DEVICE_STATE.DISCHARGING,
    });
    assertEqual(stuckUcsi.known, true, 'stuck UCSI reading is known');
    assertEqual(stuckUcsi.onBattery, true, 'stuck UCSI resolves to battery when discharging');

    const heavyLoadMains = resolvePowerSource({
        linePowerDevices: [
            { path: '/org/freedesktop/UPower/devices/line_power_AC', online: true },
        ],
        rootOnBattery: false,
        displayState: UPOWER_DEVICE_STATE.DISCHARGING,
    });
    assertEqual(heavyLoadMains.known, true, 'heavy-load Mains reading is known');
    assertEqual(heavyLoadMains.onBattery, false, 'online Mains AC stays AC under heavy load');

    const chargingUcsi = resolvePowerSource({
        linePowerDevices: [
            {
                path: '/org/freedesktop/UPower/devices/line_power_ucsi_source_psy_USBC000o002',
                online: true,
            },
        ],
        rootOnBattery: false,
        displayState: UPOWER_DEVICE_STATE.CHARGING,
    });
    assertEqual(chargingUcsi.known, true, 'charging UCSI reading is known');
    assertEqual(chargingUcsi.onBattery, false, 'charging UCSI resolves to AC');
});

// 8. Hibernate conflict warnings match the active controller path & polkit challenge
test('detectPolicyConflicts: tailors hibernate warning for lid vs idle and challenge auth', () => {
    const idleOnly = detectPolicyConflicts(
        'low-battery',
        { lidAction: 'suspend', idleAction: 'hibernate', idleTimeout: 300, screenBlank: 60 },
        { sleepMode: 'suspend' },
        { canHibernate: false, canSuspend: true }
    );
    const idleWarn = idleOnly.find(w => w.code === 'hibernate-unsupported');
    assertEqual(Boolean(idleWarn), true, 'idle-only hibernate emits warning');
    assertEqual(
        idleWarn.message.includes('may not fall back to Standby'),
        true,
        'idle-only hibernate warning does not promise Standby fallback'
    );
    assertEqual(
        idleWarn.message.includes('Lid close will fall back'),
        false,
        'idle-only hibernate warning does not mention lid fallback'
    );

    const lidOnly = detectPolicyConflicts(
        'battery',
        { lidAction: 'hibernate', idleAction: 'suspend', idleTimeout: 900, screenBlank: 300 },
        { sleepMode: 'suspend' },
        { canHibernate: false, hibernateRequiresAuth: true, canSuspend: true }
    );
    const lidWarn = lidOnly.find(w => w.code === 'hibernate-unsupported');
    assertEqual(
        lidWarn?.message.includes('requires authentication'),
        true,
        'challenge hibernate explains authentication requirement'
    );
    assertEqual(
        lidWarn?.message.includes('Lid close will fall back to Standby'),
        true,
        'lid-only hibernate explains lid Standby fallback'
    );

    const s2hAuth = detectPolicyConflicts(
        'battery',
        { lidAction: 'suspend', idleAction: 'nothing', idleTimeout: 900, screenBlank: -1 },
        { sleepMode: 'suspend-then-hibernate' },
        { canSuspend: true, canSuspendThenHibernate: false, suspendThenHibernateRequiresAuth: true }
    );
    assertEqual(
        s2hAuth.some(w => w.code === 'sleep-mode-fallback' && w.message.includes('requires authentication')),
        true,
        'challenge suspend-then-hibernate explains auth requirement'
    );
});

test('isSleepAction: classifies logind sleep methods vs non-sleep lid actions', () => {
    for (const action of ['suspend', 'suspend-then-hibernate', 'hybrid-sleep', 'hibernate'])
        assertEqual(isSleepAction(action), true, `${action} is a sleep action`);
    for (const action of ['nothing', 'system', 'lock', 'blank'])
        assertEqual(isSleepAction(action), false, `${action} is not a sleep action`);
});

if (failed > 0) {
    console.error(`\n${failed} test(s) failed, ${passed} passed.`);
    imports.system.exit(1);
}

console.log(`All ${passed} policyEngine assertions passed.`);
