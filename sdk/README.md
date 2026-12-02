# BR08 Device SDK

This folder contains the BR08 device API and its native dependencies. Use it
from the Electron main process; the native bindings cannot run in an Angular
renderer or browser context.

## Install

Copy this folder into your Electron project, then install Koffi either in the
SDK folder:

```sh
cd sdk
npm install
```

Or install it as a dependency of your Electron project:

```sh
npm install koffi
```

The device supports Linux and Windows on x64 and x86. Its native libraries must
be available as files at runtime, so keep `sdk/dependencies/library` and
`sdk/dependencies/ytzn` outside `app.asar` or configure your Electron packager
to unpack them.

## Use from Electron main

```js
const { app, ipcMain } = require("electron");
const { Br08Device } = require("./sdk");

let device;

app.whenReady().then(async () => {
  device = new Br08Device();
  device.on("statusChanged", (status) => {
    // Forward status to renderer windows as needed.
    console.log(status);
  });
  await device.initialize();
});

ipcMain.handle("br08:enable", () => device.enableDevice());
```

Expose only the operations your UI needs over a context-isolated preload/IPC
bridge; do not import this SDK directly into Angular code.

`initialize()` creates or reuses `GRGDTATM_CommCfg.ini` and
`Br08ProDevCfg.ini` beside `process.execPath`. Ensure that directory is writable
or that the configured INI files are already present there. Adjust the serial
port and device settings in the bundled `dependencies/ini` files as needed.
