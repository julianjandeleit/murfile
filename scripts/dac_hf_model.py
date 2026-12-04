"""Load and validate the pinned Hugging Face DAC 44.1 kHz checkpoint."""

import hashlib
import math
from pathlib import Path

try:
    from transformers import DacModel
except ImportError as error:
    raise SystemExit(
        "DAC Transformers dependencies are missing; install them with "
        "`python -m pip install -r requirements-dac.txt`."
    ) from error

MODEL_REPOSITORY = "descript/dac_44khz"
MODEL_REVISION = "c1bc521685adf9cfe247bc39a5ca58917eda1ac4"
MODEL_FILENAME = "model.safetensors"
WEIGHTS_SHA256 = "6128ebff483a41422b0164d079a3773b0d8d82e64c4293d775994cbf8baf913a"
SAMPLE_RATE = 44_100
HOP_LENGTH = 512
CODEBOOK_COUNT = 9
CODEBOOK_SIZE = 1024


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_dac_model(model_directory):
    directory = Path(model_directory)
    if not directory.is_dir():
        raise FileNotFoundError(f"Hugging Face DAC model directory does not exist: {directory}")
    weights = directory / MODEL_FILENAME
    if not weights.is_file():
        raise FileNotFoundError(f"Hugging Face DAC weights do not exist: {weights}")
    if sha256_file(weights) != WEIGHTS_SHA256:
        raise ValueError(
            f"DAC weights do not match {MODEL_REPOSITORY}@{MODEL_REVISION}."
        )

    model = DacModel.from_pretrained(
        str(directory.resolve()),
        local_files_only=True,
        use_safetensors=True,
    )
    config = model.config
    hop_length = math.prod(config.downsampling_ratios)
    if (config.sampling_rate, hop_length, config.n_codebooks, config.codebook_size) != (
        SAMPLE_RATE,
        HOP_LENGTH,
        CODEBOOK_COUNT,
        CODEBOOK_SIZE,
    ):
        raise RuntimeError("The supplied files do not match the pinned DAC 44.1 kHz profile.")
    return model
