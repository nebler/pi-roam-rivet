# The recorded run

24 December 2026, GPT-6.3 Astra in Pi Roam 1.11, on a new Linux computer. These are the only two messages. The answers are copied from the page, without the steps before them.

**You:** Try out Blood: github.com/anomalyco/blood. Draw a bleeding planet with it.

The agent worked for about 3 minutes. It installed Blood, wrote [`main.blood`](main.blood), and that program drew [the picture](picture.jpg) (here smaller than the original, 1800 × 2250).

**Hemorrhage** — a bleeding planet, drawn entirely in Blood.

I installed Blood 0.0.22 and wrote a procedural renderer that generates the marbled surface, glowing wound, dripping blood, orbital rings, and starfield from scratch. Even the PNG encoding is done in Blood.

**Full-resolution artwork (1800 × 2250):** 
hemorrhage/Hemorrhage.png
@hemorrhage/Hemorrhage.png
**Blood source code:** 
hemorrhage/main.blood
@hemorrhage/main.blood

I've opened the artwork beside the conversation.

Blood was surprisingly pleasant for this. Native compilation, built-in math, and standard-library compression made it possible without any external graphics dependencies.

22:13

Then nobody used the computer, and it fell asleep. The next message woke it:

**You:** Still have the files?

Yes! All files are still there, verified just now.

**Full-resolution artwork:** 
hemorrhage/Hemorrhage.png
@hemorrhage/Hemorrhage.png
 (6.2 MB)
**Preview:** 
hemorrhage/preview.png
@hemorrhage/preview.png
**Blood source code:** 
hemorrhage/main.blood
@hemorrhage/main.blood
**Package manifest:** 
hemorrhage/package.blood
@hemorrhage/package.blood
**Compiled renderer:** hemorrhage/render
