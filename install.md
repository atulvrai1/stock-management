# Install on Ubuntu

The Stock Management desktop app is distributed as an AppImage. It does not
need a traditional installer; download it, make it executable, and run it.

## 1. Download the AppImage

Download `Stock Management-1.1.1.AppImage` and save it in your `Downloads`
folder. If you received the app in a different folder, use that folder in the
commands below.

## 2. Install the FUSE library

AppImages require FUSE 2. On Ubuntu 22.04 and earlier, open Terminal and run:

```bash
sudo apt update
sudo apt install libfuse2
```

On Ubuntu 24.04 and later, use:

```bash
sudo apt update
sudo apt install libfuse2t64
```

Enter your Ubuntu password if prompted. The password will not appear as you
type.

## 3. Allow the app to run

In Terminal, run:

```bash
cd ~/Downloads
chmod +x "Stock Management-1.1.1.AppImage"
```

## 4. Launch the app

Run:

```bash
./"Stock Management-1.1.1.AppImage"
```

The next time you open it, you can run the same command without repeating
`chmod`. You can also open your Downloads folder in Files and double-click the
AppImage after allowing it to run in the file's permissions.

## Troubleshooting

- **`dlopen(): error loading libfuse.so.2`** — install the FUSE package for
  your Ubuntu version above, then launch the AppImage again.
- **`Permission denied`** — repeat the `chmod +x` command in step 3.
- **File not found** — confirm the AppImage is in `~/Downloads` and that its
  filename matches exactly.

Run the app as your normal Ubuntu user; do not launch the AppImage with `sudo`.
Your inventory data is saved locally in SQLite on that computer. To share data
between computers, configure Supabase sync using [cloud-sync.md](./cloud-sync.md).
