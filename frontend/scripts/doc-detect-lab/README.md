# Snap To Fill: the paper finder's workshop

Tools to measure and retrain the finder behind Snap To Fill (2026-12-26). Not
part of the app: nothing here is loaded by it, and `npm run check:doc-detect`
is the everyday check. Needs Python with numpy, opencv-python and PyTorch (and
`onnx` for the export), and a graphics card for training the eye. The real
pictures in `../doc-detect-photos` are used too; they stay out of git.

What ships (in `public/vendor/opencv`): `doc-eye.onnx` (sees where the paper is),
`doc-model.js` (judges outlines), `doc-finder.js` and `doc-lock.js` (the rest).

Measure (use a work folder outside the project; clips are about 30 MB each):

    python gen_clips.py work/clips 1,2,3,4        # 11 kinds of crowded scene per seed
    SETTLE=1 python score.py work/clips -v        # perfect = right number of photos, corners within 8 px

A picture that fails in real use: save it with the camera's "Save this frame"
(Admin), add it to `../doc-detect-photos` with its corners, and run
`npm run check:doc-detect`. If it needs more than a fix, retrain:

    python gen_pictures.py work/a 1 1000          # several seeds, side by side
    python train_eye.py eye.pt 26 work/a work/b   # minutes, folders; --noreal: test on the real ones unseen
    python export_eye.py eye.pt ../../public/vendor/opencv/doc-eye.onnx
    node features.cjs work/c 0/1 work/f           # other pictures than the eye was trained on
    python train_judge.py judge.json work/f.0
    python ship_judge.py judge.json plain.json    # plain: a judge trained with the eye switched off

Then raise the `?v=` numbers in `doc-detect.worker.js` and `src/lib/doc-detect.ts`.
Always keep one set of clips that nothing was tuned on, and score that last.
