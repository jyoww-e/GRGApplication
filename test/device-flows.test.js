"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const { test } = require("node:test");
const { Br08Device, API_HELP } = require("../src/device");
const { koffi, T, SIZE } = require("../src/native");
const codes = require("../src/codes");

function makeDevice() {
  const device = new Br08Device();
  device._trace = () => {};
  return device;
}

function stub(device, name, implementation) {
  Object.defineProperty(device, name, {
    configurable: true,
    value: implementation,
  });
}

test("enableDevice enables receiving and waits for the waiting status", async () => {
  const device = makeDevice();
  let inhibit;
  stub(device, "SetRecvInhibit", async (data, callbackFlag) => {
    inhibit = { data, callbackFlag };
  });
  stub(device, "GetStatus", async () => ({ data: { ucStatusID: 0x11 } }));

  assert.deepEqual(await device.enableDevice(), {
    enabled: true,
    statusId: 0x11,
  });
  assert.deepEqual(inhibit, {
    data: { ucIsInhibit: 0, ucReserved: [0, 0, 0, 0, 0, 0, 0] },
    callbackFlag: 0,
  });
});

test("payoutValue plans notes, splits hardware-sized rounds, and acknowledges payout", async () => {
  const device = makeDevice();
  const dispenseCalls = [];
  let acknowledgements = 0;
  stub(device, "GetStatus", async () => ({ data: { ucStatusID: 0x1a } }));
  stub(device, "GetCurrencyAssign", async () => ({
    data: {
      ucBillData_ValiCount: 1,
      stBillData: [
        { ucEscrowCode: 0x61, uiDenomination: 100, cCountryDesc: "PHP" },
      ],
    },
  }));
  stub(device, "GetRcUnitRecv", async () => ({
    data: {
      ucIsValidArrayCount: 1,
      stRcUnit_unit: [{ ucRcUnitNo: 1, ucEscrowCode: 0x61 }],
    },
  }));
  stub(device, "GetRcUnitCount", async () => ({
    data: {
      ucIsValidArrayCount: 1,
      stRcUnitCount_unit: [{ ucRcUnitNo: 1, RecycleCurrentCount: 40 }],
    },
  }));
  stub(device, "SendAckResponse", async () => {
    acknowledgements++;
  });
  stub(device, "Dispense", async (data, callbackFlag) => {
    dispenseCalls.push({ data, callbackFlag });
    setImmediate(() => {
      for (const id of [0x20, 0x23, 0x1a]) {
        device._handleState({
          id,
          name: `STATUS_${id}`,
          hwReturn: 0,
          counts: [],
          data: Buffer.alloc(32),
        });
      }
    });
  });

  const preview = await device.previewPayout(4000);
  assert.deepEqual(preview, {
    amount: 4000,
    currency: "PHP",
    plan: [{ unit: 1, denom: 100, count: 40 }],
  });
  assert.equal(dispenseCalls.length, 0);
  assert.deepEqual(await device.payoutValue(4000, preview.plan), {
    paid: 4000,
    currency: "PHP",
    plan: [{ unit: 1, denom: 100, count: 40 }],
    rounds: 2,
    recyclers: [
      { unit: 1, denomination: 100, level: 40 },
      { unit: 2, denomination: null, level: 0 },
      { unit: 3, denomination: null, level: 0 },
      { unit: 4, denomination: null, level: 0 },
    ],
  });
  assert.deepEqual(
    dispenseCalls.map(({ data, callbackFlag }) => ({
      count: data.stDispenseData_unit[0].ucNeedDispenseNum,
      validCount: data.ucIsValidArrayCount,
      callbackFlag,
    })),
    [
      { count: 35, validCount: 1, callbackFlag: 1 },
      { count: 5, validCount: 1, callbackFlag: 1 },
    ],
  );
  assert.equal(acknowledgements, 2);
  await assert.rejects(
    device.payoutValue(4000, [{ unit: 1, denom: 100, count: 39 }]),
    /inventory changed/,
  );
  assert.equal(dispenseCalls.length, 2);
});

test("EmptyRecycler transfers all reported notes in byte-sized batches", async () => {
  const device = makeDevice();
  const levels = new Map([
    [1, 300],
    [2, 3],
  ]);
  const cashCountCalls = [];
  const transferEvents = [];
  device.on("statusChanged", (state) => {
    if (state.event === "COLLECTING" || state.event === "COLLECTED") {
      transferEvents.push(state);
    }
  });
  stub(device, "GetStatus", async () => ({
    data: { ucStatusID: 0x1a },
  }));
  stub(device, "GetCurrencyAssign", async () => ({
    data: {
      ucBillData_ValiCount: 1,
      stBillData: [
        { ucEscrowCode: 0x61, uiDenomination: 100, cCountryDesc: "PHP" },
      ],
    },
  }));
  stub(device, "GetRcUnitRecv", async () => ({
    data: {
      ucIsValidArrayCount: 2,
      stRcUnit_unit: [
        { ucRcUnitNo: 1, ucEscrowCode: 0x61 },
        { ucRcUnitNo: 2, ucEscrowCode: 0x61 },
      ],
    },
  }));
  stub(device, "GetRcUnitCount", async () => ({
    data: {
      ucIsValidArrayCount: 2,
      stRcUnitCount_unit: [...levels].map(([ucRcUnitNo, RecycleCurrentCount]) => ({
        ucRcUnitNo,
        RecycleCurrentCount,
      })),
    },
  }));
  stub(device, "CashCount", async (request, callbackFlag) => {
    cashCountCalls.push({ request, callbackFlag });
    const activeUnits = request.stCashCountData_unit.slice(
      0,
      request.ucIsValidArrayCount,
    );
    for (const unit of activeUnits) {
      levels.set(
        unit.ucRcUnitNo,
        levels.get(unit.ucRcUnitNo) - unit.ucNeedCashCountNum,
      );
    }
    const emitState = (id, unit = 0) => {
      const data = Buffer.alloc(32);
      data[0] = unit;
      device._handleState({
        id,
        data,
        counts: [],
        raw: {
          ucStatusID: id,
          bHasData: 1,
          uc_union_devState_data_map: Array.from(data),
        },
      });
    };
    for (const unit of activeUnits) {
      emitState(0x21, unit.ucRcUnitNo);
      emitState(0x22, unit.ucRcUnitNo);
    }
    emitState(0x1a);
  });

  const result = await device.EmptyRecycler();

  assert.deepEqual(
    cashCountCalls.map(({ request, callbackFlag }) => ({
      callbackFlag,
      units: request.stCashCountData_unit
        .slice(0, request.ucIsValidArrayCount)
        .map(({ ucRcUnitNo, ucNeedCashCountNum }) => [
          ucRcUnitNo,
          ucNeedCashCountNum,
        ]),
    })),
    [
      { callbackFlag: 0, units: [[1, 255], [2, 3]] },
      { callbackFlag: 0, units: [[1, 45]] },
    ],
  );
  assert.deepEqual(result, {
    transferredNotes: 303,
    recyclers: [
      { unit: 1, denomination: 100, level: 0 },
      { unit: 2, denomination: 100, level: 0 },
      { unit: 3, denomination: null, level: 0 },
      { unit: 4, denomination: null, level: 0 },
    ],
  });
  assert.equal(transferEvents.length, 6);
  assert.ok(
    transferEvents.every(
      (state) =>
        state.value === 100 &&
        state.raw.ucStatusID === (state.event === "COLLECTING" ? 0x21 : 0x22),
    ),
  );
});

test("payoutValue rejects invalid and unavailable amounts without dispensing", async () => {
  const device = makeDevice();
  let dispenseCalled = false;
  stub(device, "GetStatus", async () => ({ data: { ucStatusID: 0x1a } }));
  stub(device, "GetCurrencyAssign", async () => ({
    data: {
      ucBillData_ValiCount: 1,
      stBillData: [{ ucEscrowCode: 0x61, uiDenomination: 500 }],
    },
  }));
  stub(device, "GetRcUnitRecv", async () => ({
    data: {
      ucIsValidArrayCount: 1,
      stRcUnit_unit: [{ ucRcUnitNo: 1, ucEscrowCode: 0x61 }],
    },
  }));
  stub(device, "GetRcUnitCount", async () => ({
    data: {
      ucIsValidArrayCount: 1,
      stRcUnitCount_unit: [{ ucRcUnitNo: 1, RecycleCurrentCount: 1 }],
    },
  }));
  stub(device, "Dispense", async () => {
    dispenseCalled = true;
  });

  await assert.rejects(device.payoutValue(0), /positive safe integer/);
  await assert.rejects(device.payoutValue(200), /Cannot pay exactly 200/);
  assert.equal(dispenseCalled, false);
});

test("payoutValue refuses a bill that is currently in escrow", async () => {
  const device = makeDevice();
  let dispenseCalled = false;
  stub(device, "GetStatus", async () => ({ data: { ucStatusID: 0x13 } }));
  stub(device, "Dispense", async () => {
    dispenseCalled = true;
  });

  await assert.rejects(device.payoutValue(100), /requires an idle device/);
  assert.equal(dispenseCalled, false);
});

test("payout DISPENSING values and total follow observed recycler count changes", () => {
  const device = makeDevice();
  device._activePayout = {
    counts: new Map([
      [1, 4],
      [2, 2],
    ]),
    assignments: new Map([
      [1, { denom: 500, desc: "PHP" }],
      [2, { denom: 1000, desc: "PHP" }],
    ]),
    dispensedTotal: 0,
    currentDispensedValue: 0,
  };
  const events = [];
  device.on("statusChanged", (event) => events.push(event));
  stub(device, "_autoAck", () => {});
  const state = {
    id: 0x20,
    name: "PAYING (0x20)",
    data: Buffer.alloc(32),
    counts: [
      { unit: 1, count: 4 },
      { unit: 2, count: 1 },
    ],
  };

  const completeDispenseStep = (counts, repeatPaying = false) => {
    const snapshot = { ...state, counts };
    device._handleState(snapshot);
    if (repeatPaying) device._handleState(snapshot);
    device._handleState({
      ...snapshot,
      id: 0x24,
      name: "PAY_STAY (0x24)",
    });
    device._handleState({
      ...snapshot,
      id: 0x23,
      name: "PAY_VALID (0x23)",
    });
  };
  completeDispenseStep(
    [
      { unit: 1, count: 4 },
      { unit: 2, count: 1 },
    ],
    true,
  );
  completeDispenseStep([
    { unit: 1, count: 4 },
    { unit: 2, count: 0 },
  ]);
  completeDispenseStep([
    { unit: 1, count: 3 },
    { unit: 2, count: 0 },
  ]);
  completeDispenseStep([
    { unit: 1, count: 2 },
    { unit: 2, count: 0 },
  ]);

  assert.deepEqual(
    events.filter((event) =>
      ["DISPENSING", "PAY_STAY", "PAY_VALID"].includes(event.event),
    ),
    [
      { event: "DISPENSING", value: 1000, total: 1000 },
      { event: "PAY_STAY", value: 1000, total: 1000 },
      { event: "PAY_VALID", value: 1000, total: 1000 },
      { event: "DISPENSING", value: 1000, total: 2000 },
      { event: "PAY_STAY", value: 1000, total: 2000 },
      { event: "PAY_VALID", value: 1000, total: 2000 },
      { event: "DISPENSING", value: 500, total: 2500 },
      { event: "PAY_STAY", value: 500, total: 2500 },
      { event: "PAY_VALID", value: 500, total: 2500 },
      { event: "DISPENSING", value: 500, total: 3000 },
      { event: "PAY_STAY", value: 500, total: 3000 },
      { event: "PAY_VALID", value: 500, total: 3000 },
    ],
  );
});

test("custom flow methods are included in API help", () => {
  assert.deepEqual(API_HELP.enableDevice.sample, []);
  assert.deepEqual(API_HELP.startCashInSession.sample, []);
  assert.deepEqual(API_HELP.stopCashInSession.sample, []);
  assert.deepEqual(API_HELP.previewPayout.sample, [1700]);
  assert.deepEqual(API_HELP.getRecyclerInventory.sample, []);
  assert.deepEqual(API_HELP.EmptyRecycler.sample, []);
  assert.deepEqual(API_HELP.payoutValue.sample, [1700]);
  assert.ok(API_HELP.configureRecyclerUnits);
  assert.deepEqual(API_HELP.setDenominationInhibit.sample, [
    { accept: [100, 500] },
  ]);
});

test("setDenominationInhibit configures current denominations by escrow code", async () => {
  const device = makeDevice();
  let enableCall;
  stub(device, "GetCurrencyAssign", async () => ({
    data: {
      ucBillData_ValiCount: 8,
      stBillData: [
        { ucEscrowCode: 0x61, uiDenomination: 0 },
        { ucEscrowCode: 0x62, uiDenomination: 20 },
        { ucEscrowCode: 0x63, uiDenomination: 50 },
        { ucEscrowCode: 0x64, uiDenomination: 100 },
        { ucEscrowCode: 0x65, uiDenomination: 200 },
        { ucEscrowCode: 0x66, uiDenomination: 500 },
        { ucEscrowCode: 0x67, uiDenomination: 1000 },
        { ucEscrowCode: 0x68, uiDenomination: 0 },
      ],
    },
  }));
  stub(device, "GetBill_escrowCode_enable", async () => ({
    data: {
      ucIsEnable_escrowCode_bill: new Uint8Array([1, 1, 1, 1, 1, 0, 1, 0]),
      ucIsEnable_escrowCode_bill_reservred: new Uint8Array([
        0, 1, 0, 1, 0, 1, 0, 1,
      ]),
    },
  }));
  stub(device, "SetBill_escrowCode_enable", async (data, callbackFlag) => {
    enableCall = { data, callbackFlag };
    return { returnCode: 0, deviceReturn: {} };
  });

  assert.deepEqual(
    await device.setDenominationInhibit({
      accept: [100, 500],
    }),
    {
      returnCode: 0,
      deviceReturn: {},
      enabled: [100, 500],
      disabled: [20, 50, 200, 1000],
    },
  );
  assert.equal(enableCall.callbackFlag, 0);
  assert.deepEqual(enableCall.data, {
    ucIsEnable_escrowCode_bill: [0, 0, 0, 1, 0, 1, 0, 0],
    ucIsEnable_escrowCode_bill_reservred: [0, 1, 0, 1, 0, 1, 0, 1],
  });

  assert.deepEqual(await device.setDenominationInhibit({ accept: [] }), {
    returnCode: 0,
    deviceReturn: {},
    enabled: [],
    disabled: [20, 50, 100, 200, 500, 1000],
  });
  assert.deepEqual(enableCall.data.ucIsEnable_escrowCode_bill, [
    0, 0, 0, 0, 0, 0, 0, 0,
  ]);
});

test("setDenominationInhibit rejects unsupported configuration fields and denominations", async () => {
  const device = makeDevice();
  let setCalled = false;
  stub(device, "GetCurrencyAssign", async () => ({
    data: {
      ucBillData_ValiCount: 1,
      stBillData: [{ ucEscrowCode: 0x61, uiDenomination: 100 }],
    },
  }));
  stub(device, "GetBill_escrowCode_enable", async () => ({
    data: {
      ucIsEnable_escrowCode_bill: new Array(8).fill(1),
      ucIsEnable_escrowCode_bill_reservred: new Array(8).fill(0),
    },
  }));
  stub(device, "SetBill_escrowCode_enable", async () => {
    setCalled = true;
  });

  await assert.rejects(device.setDenominationInhibit({ reject: [100] }), /accept array/);
  await assert.rejects(
    device.setDenominationInhibit({ accept: [100], reject: [] }),
    /only an accept array/,
  );
  await assert.rejects(
    device.setDenominationInhibit({ accept: [500] }),
    /Denomination 500 is not available/,
  );
  assert.equal(setCalled, false);
});

test("configureRecyclerUnits supports repeated denominations in explicit and automatic assignments", async () => {
  const device = makeDevice();
  let assignment;
  stub(device, "GetCurrencyAssign", async () => ({
    data: {
      ucBillData_ValiCount: 3,
      stBillData: [
        { ucEscrowCode: 0x61, ucCountryType: 1, uiDenomination: 100, cCountryDesc: "PHP" },
        { ucEscrowCode: 0x62, ucCountryType: 1, uiDenomination: 500, cCountryDesc: "PHP" },
        { ucEscrowCode: 0x63, ucCountryType: 1, uiDenomination: 1000, cCountryDesc: "PHP" },
      ],
    },
  }));
  stub(device, "GetRcUnitRecv", async () => ({
    data: {
      ucIsValidArrayCount: 1,
      stRcUnit_unit: [{ ucRcUnitNo: 1, ucEscrowCode: 0x63 }],
    },
  }));
  stub(device, "SetRcUnitRecv", async (data, callbackFlag) => {
    assignment = { data, callbackFlag };
    return { returnCode: 0, deviceReturn: {} };
  });

  const result = await device.configureRecyclerUnits({
    1: 1000,
    2: 100,
    3: 100,
    4: 500,
  });

  assert.equal(assignment.callbackFlag, 0);
  assert.equal(assignment.data.ucIsValidArrayCount, 4);
  assert.deepEqual(
    assignment.data.stRcUnit_unit
      .slice(0, assignment.data.ucIsValidArrayCount)
      .map((unit) => [unit.ucRcUnitNo, unit.ucEscrowCode]),
    [
      [1, 0x63],
      [2, 0x61],
      [3, 0x61],
      [4, 0x62],
    ],
  );
  assert.equal(assignment.data.stRcUnit_unit[0].uiDenomination_out, 0);
  assert.equal(result.configured.length, 4);
  assert.deepEqual(
    result.configured.map(({ unit, denomination }) => [unit, denomination]),
    [
      [1, 1000],
      [2, 100],
      [3, 100],
      [4, 500],
    ],
  );

  const positionalResult = await device.configureRecyclerUnits(100, 1000);
  assert.deepEqual(
    positionalResult.configured.map(({ unit, denomination }) => [
      unit,
      denomination,
    ]),
    [
      [1, 1000],
      [2, 100],
    ],
  );
  assert.deepEqual(
    assignment.data.stRcUnit_unit
      .slice(0, assignment.data.ucIsValidArrayCount)
      .map(({ ucRcUnitNo, ucEscrowCode }) => [ucRcUnitNo, ucEscrowCode]),
    [
      [1, 0x63],
      [2, 0x61],
    ],
  );

  const singleResult = await device.configureRecyclerUnits(1000);
  assert.deepEqual(
    singleResult.configured.map(({ unit, denomination }) => [
      unit,
      denomination,
    ]),
    [
      [1, 1000],
      [2, 1000],
    ],
  );
  assert.deepEqual(
    assignment.data.stRcUnit_unit
      .slice(0, assignment.data.ucIsValidArrayCount)
      .map(({ ucRcUnitNo, ucEscrowCode }) => [ucRcUnitNo, ucEscrowCode]),
    [
      [1, 0x63],
      [2, 0x63],
    ],
  );

  const repeatedResult = await device.configureRecyclerUnits(100, 100);
  assert.deepEqual(
    repeatedResult.configured.map(({ unit, denomination }) => [
      unit,
      denomination,
    ]),
    [
      [1, 100],
      [2, 100],
    ],
  );
});

test("native completion and disconnect callbacks use statusChanged", async () => {
  const device = makeDevice();
  const completed = once(device, "statusChanged");
  device._onCallback(2, null, 0, 7, 0x1234);
  assert.deepEqual((await completed)[0], {
    event: "OPERATION_COMPLETE",
    value: {
      result: 7,
      endCode: 0x1234,
      endDesc: codes.sf(0x1234),
    },
  });

  const disconnected = once(device, "statusChanged");
  device._onCallback(1, null, 0, 0, 0);
  assert.deepEqual((await disconnected)[0], {
    event: "DISCONNECTED",
    value: null,
  });
});

test("status, hardware-log, and firmware callbacks use statusChanged", async () => {
  const device = makeDevice();
  const statusChangedEvent = once(device, "statusChanged");
  device._onCallback(3, Buffer.alloc(SIZE.DevState), SIZE.DevState, 0, 0);
  const statusEvent = (await statusChangedEvent)[0];
  assert.equal(statusEvent.event, "UNKNOWN");
  assert.equal(statusEvent.value, null);
  assert.equal(statusEvent.raw, undefined);

  const logEvent = once(device, "statusChanged");
  const logData = Buffer.alloc(SIZE.LogProgress);
  device._onCallback(4, logData, logData.length, 0, 0);
  assert.deepEqual((await logEvent)[0], {
    event: "HARDWARE_LOG_PROGRESS",
    value: koffi.decode(logData, T.LogProgress),
  });

  const firmwareEvent = once(device, "statusChanged");
  const firmwareData = Buffer.alloc(SIZE.FirmwareProgress);
  device._onCallback(5, firmwareData, firmwareData.length, 0, 0);
  assert.deepEqual(
    (await firmwareEvent)[0],
    {
      event: "FIRMWARE_PROGRESS",
      value: koffi.decode(firmwareData, T.FirmwareProgress),
    },
  );
});

test("status callback parsing maps standalone status and recycler counts", () => {
  const device = makeDevice();
  const state = device._parseState({
    ucStatusID: 0x13,
    bHasData: 1,
    ushHwRetrun: 4,
    uc_union_devState_data_map: new Array(32).fill(0),
    stRcUnitCount: {
      ucIsValidArrayCount: 1,
      stRcUnitCount_unit: [
        { ucRcUnitNo: 2, RecycleCurrentCount: 9 },
      ],
    },
  });

  assert.equal(state.id, 0x13);
  assert.equal(state.name, "ESCROW (0x13)");
  assert.equal(state.hasData, true);
  assert.equal(state.hwReturn, 4);
  assert.equal(state.raw.ucStatusID, 0x13);
  assert.equal(state.raw.ushHwRetrun, 4);
  assert.deepEqual(state.counts, [{ unit: 2, count: 9 }]);
  assert.equal(state.data.length, 32);
});

test("cash-in emits stacking, stored, and stacked events with denomination values", async () => {
  const device = makeDevice();
  const acceptCalls = [];
  stub(device, "enableDevice", async () => ({
    enabled: true,
    statusId: 0x11,
  }));
  stub(device, "CashIn", async (callbackFlag) => {
    acceptCalls.push(callbackFlag);
  });
  stub(device, "_autoAck", () => {});
  stub(device, "GetStatus", async () => ({
    data: { ucStatusID: 0x11 },
  }));
  stub(device, "SetRecvInhibit", async () => {});
  const events = [];
  device.on("statusChanged", (event) => events.push(event));

  const session = await device.startCashInSession();
  for (const [denomination, unit] of [
    [1000, 2],
    [100, 0],
  ]) {
    const data = Buffer.alloc(32);
    data.write("PHP", 4, "ascii");
    data.writeUInt32LE(denomination, 12);
    device._handleState({ id: 0x13, data, counts: [] });
    device._handleState({ id: 0x15, data, counts: [] });
    device._handleState({ id: 0x14, data, counts: [] });
    const stackedData = Buffer.alloc(32);
    stackedData[0] = unit;
    device._handleState({ id: 0x16, data: stackedData, counts: [] });
  }

  assert.deepEqual(events, [
    { event: "STACKING", value: 1000 },
    { event: "STORED", value: 1000 },
    { event: "STACKING", value: 100 },
    { event: "STACKED", value: 100 },
  ]);
  assert.deepEqual(acceptCalls, [1, 1]);
  assert.deepEqual(await device.stopCashInSession(), {
    total: 1100,
    notes: 2,
    currency: "PHP",
    by: [
      [1000, 1],
      [100, 1],
    ],
  });
  assert.equal(Br08Device.statusEventName(0x20), "DISPENSING");
});
