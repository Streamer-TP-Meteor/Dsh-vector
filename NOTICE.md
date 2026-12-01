# Third-party notices

This plugin **bundles no third-party code**. At runtime it talks to the following
components, which you install and license separately:

| Component | License | Notes |
|---|---|---|
| Qwen3-Embedding-0.6B | Apache-2.0 (Alibaba Qwen) | downloaded from Hugging Face on first use |
| Qwen3-Reranker-0.6B | Apache-2.0 (Alibaba Qwen) | optional, off by default |
| PyTorch | BSD-3-Clause | CPU wheel |
| sentence-transformers, transformers, tokenizers, safetensors, numpy, scipy, huggingface_hub | Apache-2.0 / BSD-3-Clause as declared by their authors | installed into the plugin's private `.venv` |
| pypdf | BSD-3-Clause | PDF text extraction, optional |

**Model licences are the model publishers' to state, not ours.** The table above
records what the upstream repositories declared when this release was cut; before
you redistribute a build that contains model weights, or use one commercially,
read the licence file in the model repository you actually downloaded from. The
plugin does not relicense them.

Since 3.1.0 the Python engine (`engine/*.py`) ships inside the plugin package and
is covered by the same MIT license as the rest of the plugin. It is not a
third-party component; the packages it imports are listed above.

The plugin's own code is MIT — see [LICENSE](LICENSE).
