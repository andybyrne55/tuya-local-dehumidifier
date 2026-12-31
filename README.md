# tuya-local-dehumidifier

The shared base of Homebridge plugins for Tuya WiFi dehumidifiers. **This is not a plugin.** Install the one for your unit; it
brings this package along:

- [homebridge-probreeze-omnidry](https://github.com/andybyrne55/homebridge-probreeze-omnidry) for the Pro Breeze OmniDry 20L
- [homebridge-electriq-dehumidifier](https://github.com/andybyrne55/homebridge-electriq-dehumidifier) for the electriQ DESD9LW

## What it does

- Talks to units over the local network with Tuya protocol 3.3 or 3.5. No cloud, no runtime dependencies.
- Treats a command as done only when the unit reports the new value, and retries it otherwise.
- Provides the HomeKit accessory: main control, mode switches, sensors, tank alert and filter reminder.
- Keeps the names of the controls when the Home app replaces them with generic ones.
- Handles the quirks of a unit as its description says: modes that lock settings, units that ignore settings while they are off,
  and modes that must never start from HomeKit.

## Making a plugin

A plugin is a description of its models and a settings page:

```ts
import { createPlugin, type Model } from 'tuya-local-dehumidifier';

const myModel: Model = { /* which data point does what */ };

export default createPlugin({
  module: import.meta.url,
  platformName: 'MyDehumidifier',
  models: { 'my-model': myModel },
});
```

The `Model` type is described in
[`src/model.ts`](https://github.com/andybyrne55/tuya-local-dehumidifier/blob/main/src/model.ts).

`tuya-local-dehumidifier/testing` has a simulated unit (`FakeDevice`), a way to run the plugin against Homebridge's real API
(`launch`), and a check that the settings page fits the models (`checkSchema`). The plugins above show how to use them.

## Credits

The understanding of the protocol builds on [tinytuya](https://github.com/jasonacox/tinytuya). Not affiliated with Tuya.
