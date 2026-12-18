#!/usr/bin/env node
import { DEFAULT_PROJECT_URL, getFlowPage, PROFILE_DIR } from "./chrome.js";

const page = await getFlowPage(DEFAULT_PROJECT_URL, { headless: false });
await page.bringToFront();
console.log(`Chrome open: ${page.url()}\nProfile: ${PROFILE_DIR}\nSign in to Google in that window if needed.`);
process.exit(0);
