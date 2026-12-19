# MiniMaxTavern 2.3.0

[简体中文](README.md) · English

MiniMaxTavern is a roleplay plugin for **MiniMax Code**. Create characters, explore branching stories, run group chats and carry a story into a new conversation with a summary and its variables. MiniMax Code is the only supported host.

## Install or upgrade

Paste this request into MiniMax Code to install the latest version.

```text
Please install or upgrade MiniMaxTavern from https://github.com/Tenhi98/MiniMaxTavern.
Clone the repository into a temporary directory and follow INSTALL-FOR-AI.md at its root to deploy both plugins, verify pairing and clean up the temporary clone. Preserve my existing data and never display any keys.
```

For a manual installation, use Node.js 20 or later. Extract the ZIP and run the following command in the folder containing this README.

```sh
node scripts/deploy.mjs
```

The script installs the mini app and its account bridge under `~/.minimax/plugins/`. It reuses the local pairing key on upgrades. Cards, stories, media and settings live in a separate data folder.

Refresh the mini app list or restart MiniMax Code. Open MiniMaxTavern and select **English** in the top bar. The app starts in Simplified Chinese and remembers your selection on this device. Select **简体中文** to switch back.

## Start your first story

1. Open any existing chat in the main MiniMax Code window to connect your signed-in account. You can also set up a custom API under **Connections**.
2. Choose **Start chatting** under a sample character, import a PNG or JSON card, or select **Create a card**. Try asking the lighthouse keeper for the “tide password”. Select **Prompt** to see the lore that will be included.
3. Open **Memory** to write a summary, then type `/save Fog Harbor` to create a checkpoint. Without a summary, saving can request one from the selected model.
4. Type `/load Fog Harbor` to continue in a fresh chat. The original story stays in your library. The aliases `/存档`, `/读取存档` and `/读档` work in either language.

The language setting changes the interface, new sample cards, unmodified built-in prompts and new summary instructions. It leaves existing stories, imported cards, user-written prompts and saved text intact. Model replies can also depend on the card, conversation and custom instructions. The browser speech engine prefers voices in the selected language unless you choose a voice.

## Connections and privacy

The account bridge communicates with the mini app over the local loopback interface. Generating replies or summaries uses the selected account or API provider. Cloud speech, image and video requests use the corresponding configured services and may incur charges. Switching the interface language works offline.

## Development

Run `node scripts/check-release.mjs` to scan the source tree before publishing. Run `node scripts/test.mjs` with Node.js 22.13 or later for the offline test suite. Use `node scripts/deploy.mjs --stage` to check installation in the isolated `.tools` directory.
