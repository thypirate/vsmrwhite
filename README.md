# Mr. White — VS Code Extension

A social deduction game you can play in your vscode.

![mr-white](https://media3.giphy.com/media/v1.Y2lkPTc5MGI3NjExbGd6c2VqdHd6bDBramVpN2VnYWZ4aXJsdDZqMXR1eGJ4dmJodDIwMiZlcD12MV9pbnRlcm5hbF9naWZfYnlfaWQmY3Q9Zw/c6gGpKExlvtgCO297x/giphy.gif)

## How the game works

Play with 3 to 10 players.

One player is secretly assigned as **Mr. White**. Everyone else receives the same secret word. Players write clues, then vote for who they think is Mr. White.

A tie removes one of the tied players at random. Mr. White wins by surviving until two players remain, or by guessing the word within 30 seconds after being caught.

## Install

[How to install Visual Studio Code extensions](https://code.visualstudio.com/docs/editor/extension-gallery)

[Direct link to Visual Studio Code Marketplace](https://marketplace.visualstudio.com/items?itemName=guypirate.mr-white)

## Usage

1. Click the **Mr. White** icon in the Activity Bar.
2. Sign in with your GitHub account.
3. Create a room or join one with a room code.
4. The host starts the game once at least 3 players are in the room.

## Login and data

The extension asks GitHub only for `read:user`. The game server uses the GitHub token to check who you are and does not store it.

The server stores your GitHub ID, username, avatar address, and scores. Clues stay with the room until the room is deleted.

## Run it locally

1. Run `npm ci` in the root.
2. Run `npm ci` in `server/`.
3. Run `npm run dev` in `server/`.
4. Press F5.
5. Run `node scripts/bots.mjs CODE 3`.

## License

Licensed under MIT
