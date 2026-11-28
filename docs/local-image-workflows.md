# Add an image workflow from your ComfyUI

Run your chosen image workflow in ComfyUI first. Export it in **API format**. Put the exported JSON and a small mapping file in `app/.private-data/image-workflows/` on the Mogfield server. You can create this directory or choose a different one with `MOGFIELD_IMAGE_WORKFLOW_DIR`. Mogfield reads these files when the image model menu loads. Reopen the Image page after editing them.

For example, save `portrait.json` and `portrait.mogfield.json` together. The second file maps the controls in Mogfield to the node IDs and input names in your export. Replace the example node IDs with the IDs in your graph.

```json
{
  "label": "My portrait workflow",
  "workflow": "portrait.json",
  "prompt": ["6", "text"],
  "output": "9",
  "references": ["12"],
  "width": ["5", "width"],
  "height": ["5", "height"],
  "seed": ["3", "seed"]
}
```

- `prompt` identifies the text input for the user's instructions. `output` identifies the `SaveImage` node used for the result. Mogfield runs only the nodes feeding that output and saves one PNG to the library.
- `references` lists each `LoadImage` node in upload order. Each slot requires a picture from Mogfield. Omit it or use `[]` for text-to-image. A workflow with one slot also appears in Character Studio. For workflows with two or more slots, use the Image page.
- Omit both `width` and `height` to keep the resolution from your workflow. Map both to accept the Shape setting. Omit `seed` to keep the exported seed or map a numeric seed input for a new seed per job.
- Your checkpoint, LoRAs, sampler and other workflow settings stay in the export. Mogfield checks the connected backend for required node classes and the values exposed by its loader menus. The model selector displays missing inputs. ComfyUI performs its full validation and rendering when you submit the job.

Use trusted local nodes. Comfy partner API nodes are excluded. Third-party custom nodes run with the same access they already have in your ComfyUI installation. When moving Mogfield to RunPod, copy these two configuration files and make the same models and custom nodes available to the selected ComfyUI backend.
