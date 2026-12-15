'use strict';
// A stand-in adb for the tests: records every call in FAKE_ADB_LOG and answers like a phone.
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_ADB_LOG, `${JSON.stringify(args)}\n`);
const line = args.join(' ');
if (args[0] === 'devices') process.stdout.write(`List of devices attached\n${process.env.FAKE_ADB_DEVICES || 'R58M123 device product:a52 model:SM_A525M device:a52q'}\n`);
else if (line.includes('uiautomator dump')) process.stdout.write('<?xml version="1.0"?><hierarchy><node text="Share" content-desc="" clickable="true" resource-id="com.app:id/share_button" bounds="[900,100][1000,200]" /><node text="" content-desc="" clickable="false" bounds="[0,0][10,10]" /><node text="Jo&amp;o" content-desc="Profile" clickable="false" bounds="[0,300][200,400]" /></hierarchy>');
else if (line.includes('screencap')) process.stdout.write(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
else if (line.includes('content query')) process.stdout.write('Row: 0 _id=77\n');
else if (line.includes('pm list packages')) process.stdout.write(process.env.FAKE_ADB_KEYBOARD ? 'package:com.android.adbkeyboard\n' : '');
else if (line.includes('am start')) process.stdout.write('Starting: Intent { act=android.intent.action.SEND }\n');
else process.stdout.write('ok\n');
