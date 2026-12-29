# Downloads and memory

Read from the Unity files of the build from December 26, 2026. Nothing here was measured in the live game.

## 1. The shared bundle is downloaded three times

The hub, the portal and the castle each ask for their own `albion-common` bundle.

- Hub and portal: identical except for 1 object out of 1439.
- Castle: about 98% the same.

Someone who visits all three downloads about 31 MB for nothing. One shared bundle would fix it.

## 2. Compressed textures are in desktop formats

Every compressed texture in the 12 files checked is DXT or BC. Most phones can't use those, so Unity normally unpacks them to raw, which takes 4 to 8 times more memory. An ASTC build for phones should help. Not tested on a phone.

## 3. The palette texture is uncompressed

`palette` is 2048x2048 RGBA32 with mips: 22 MB, and about half of it is empty grey. It is in the main combat data and in `weapon-shared`. BC7 would be around 5.6 MB on desktop. Check that the small color squares don't bleed.

## 4. The same textures are packed several times

65 textures appear in more than one of the 12 files checked, about 148 MB extra once unpacked. Examples: `CHARACTERS_14129`, `CHARACTERS_14118`, the ghost smoke textures and the Unity splash logo. They are not all loaded at the same time.

## 5. The biggest scene

`cascade` is a 130 MB download and 241 MB unpacked. The next one, `campcascade`, is 51 MB.
