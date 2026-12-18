# Market Lab

## OpenAI research agent

In the OpenAI API Platform, create or select a project, enable API billing, and create a project API key. Set `OPENAI_API_KEY` in the Market Lab Render service's Environment tab and redeploy. Optionally set `OPENAI_MODEL` to a Responses API model with web search and function calling enabled for your project. The default is `gpt-6.1-terra`. Keep the key on Render. Search and model calls are billed to your API project.

The dashboard calls the Responses API directly. The system instructions are in `agent-instructions.md`. You can reuse them in an API Platform agent if you later move to a saved agent. A saved Agent ID is not used by this integration.

The implementation uses OpenAI's built-in `web_search` tool and one local function tool, `propose_strategy_settings`. The server supplies the current strategy settings and latest research snapshot. The proposal function accepts nullable values for strategy, exposure, cap, slots, lookback, trendFilter and enabled, plus a reason. A user approves the proposal on the dashboard. The server validates the settings, rejects stale proposals, and applies changes through the normal settings path. The agent runs on demand and never starts orders itself. The last few chat turns are kept in the open dashboard tab and sent with follow-up requests.

If integrating an external agent through MCP later, expose a read-only `get_strategy_snapshot` tool and a `propose_strategy_settings` tool that returns a proposal for dashboard approval. Keep the actual settings write on the authenticated Market Lab backend. Use OpenAI's built-in web search for news and filings. This release uses in-process tools and requires no MCP endpoint or separate agent deployment.

Commit the deployment files together, including `login.html`, `app.webmanifest`, `install.js`, `sw.js`, and both robot PNGs. After deployment, open your Render HTTPS address in Chrome for Android and select **Install Market Lab**. Open it from the blue robot icon. Hosted sign-in uses the existing `MARKET_LAB_PASSWORD`. The installed dashboard connects to Render and needs an internet connection.

Market Lab is a local paper-trading dashboard. It starts with $10,000 in simulated cash and covers SPY, QQQ, DIA, IWM, XLV, and XLP. It uses Node.js 22 or newer and has no package installation step.

## Setup on Windows

1. Install Node.js LTS if `node --version` fails. Open PowerShell in the extracted project folder.
2. Create a Twelve Data account and obtain a personal API key. The key needs access to daily US ETF time series for all six symbols. Each refresh uses six symbol credits. At a four-hour cadence, a continuously running process uses up to 36 symbol credits per day, plus startup and manual refreshes.
3. In PowerShell run the commands below. Replace the placeholder with your key. The key is kept on the server side in that PowerShell process.

```powershell
$env:TWELVE_DATA_API_KEY = 'paste-your-key-here'
node server.mjs
```

4. Open http://127.0.0.1:8787. Leave the terminal open for scheduled checks and use Ctrl+C to stop. The computer must stay awake for unattended checks. On restart, provide the key again if using a new terminal. State is saved under paper-data. Run from the same folder each time, and run only one server against a given account directory.
5. The dashboard is local to your machine. For overnight operation, keep this process running or configure a persistent machine to run it. Hosted access would need its own authentication, HTTPS, and persistent storage.

## Demo and verification

Use a separate terminal or stop any existing instance before switching modes.

```powershell
$env:PAPER_DEMO = '1'
node server.mjs --self-test
node server.mjs
```

Demo mode uses synthetic prices and a separate paper-demo-data account. Clear the mode before using real data with `Remove-Item Env:PAPER_DEMO`.

## How the simulator works

Use **Simulated cash** to deposit or withdraw funds. Changes take effect immediately and persist across restarts. Withdrawals come from available cash and must leave at least one cent in account value. Trading returns and the performance chart adjust for cash flows. A queued rebalance uses the new account size when it fills.

- A backend timer polls the real-data provider on startup and every four hours. Check market data performs an extra poll. The input is daily OHLC bars, so repeated checks of the same completed session do not trade. To avoid partial live candles, the current New York calendar date is excluded even after the market closes.
- Research uses ETF price momentum, deviation from the 50-session moving average, and the count of ETFs above that average. SPY supplies a broad-market proxy. This version performs quantitative price research and has no news ingestion.
- The momentum strategy ranks positive lookback returns. Mean reversion ranks ETFs below their 50-session average by distance from the average. With the trend filter enabled, SPY below its average results in a cash target. Selected ETFs receive equal target weights subject to the allocation and individual caps.
- Each newly observed session generates a rebalance for the next session. The simulator records a paper fill using that next session's published open once its daily bar becomes available. If several sessions pass while the server is off, only the already queued target can fill, and a new signal uses the latest available session. There is no live broker, AI, or autonomous real-money execution.
- Changing controls cancels the pending rebalance. Fresh signals use the settings when the next completed session is observed. Zero maximum allocation targets cash on the normal rebalance schedule. Turning trading off cancels pending orders and leaves open holdings in place.
- The account uses whole shares, no shorts, no borrowing, and a modeled 0.10% cost on each fill. Opening gaps can move actual allocations away from targets. Performance uses closing marks and an SPY price benchmark. It excludes dividends, taxes, cash interest, and split adjustments to held share counts. Paper results are a functional test rather than an estimate of live fill quality or a principal guarantee.
- Market-data errors and mismatched latest session dates leave the account unchanged. State includes the most recent successful research report and completed simulated fills.

For a private GitHub repository, commit the source files and this guide. Keep account folders and credentials local.
