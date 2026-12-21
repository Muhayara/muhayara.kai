"""Offline whisper.cpp. Input is 16 kHz mono signed PCM produced by FFmpeg."""
import hashlib
import json
import os
import sys
from pathlib import Path

import numpy as np
from pywhispercpp.model import Model

model = Path(sys.argv[1]).resolve(strict=True)
with model.open("rb") as source:
    if hashlib.file_digest(source, "sha256").hexdigest() != "818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7":
        raise ValueError("unexpected model")

samples = np.fromfile(sys.argv[2], dtype="<i2", count=16000 * 300 + 1)
if samples.size > 16000 * 300:
    print(json.dumps({"error": "duration"}))
elif not samples.size or np.max(np.abs(samples.astype(np.int32))) < 80:
    print(json.dumps({"error": "silent"}))
else:
    audio = samples.astype(np.float32) / 32768
    engine = Model(str(model), n_threads=2, params_sampling_strategy=1,
                   beam_search={"beam_size": 3, "patience": -1.0}, language=sys.argv[3], no_context=True,
                   print_progress=False, print_realtime=False, redirect_whispercpp_logs_to=os.devnull)
    segments = engine.transcribe(audio)
    print(json.dumps({"text": " ".join(s.text.strip() for s in segments).strip()}))
