# SwiftDrop Voice Agent

Ada is a voice agent built with Aethex. She calls riders who haven't finished registering, books their bike inspection and saves the result in a Google Sheet.

Agent ID: `1bd9ca47-7570-4d2f-8c1e-1741c5519404`

## Where to find things
- Agent prompt and settings: `agent/`
- Integration code: `integration/`
- Script to set up the agent: `aethex.py`
- Tests for the Google Sheet code: `tests/`
- Google Sheet screenshots: `screenshots/`
- Goals, success criteria, questions, assumptions: `SwiftDrop-Agent-Design.docx`
- Test results and improvements: `TESTING.md` (full calls in `transcripts.md`)

## How it works
1. Before a call, the rider's info is loaded from the sheet into the agent.
2. During the call, Ada books the inspection and logs how it went.
3. After the call, Aethex sends a report to the sheet.

## Use of Relay
Aethex blocks the redirects that Google Apps Script sends, so there is a small relay, Cloudflare Worker between them.

## Known issues
- English only, because Pidgin needs Aethex's enterprise plan
- Most call transcripts don't save to the sheet yet
- Only one rider can be tested at a time
