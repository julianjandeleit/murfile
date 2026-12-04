"""Frame-aligned chunk windows for bounded-memory DAC encoding."""


def contextual_frame_ranges(total_frames, core_frame_count, context_frames):
    if total_frames < 1:
        raise ValueError("total_frames must be positive.")
    if core_frame_count < 1:
        raise ValueError("core_frame_count must be positive.")
    if context_frames < 0:
        raise ValueError("context_frames must be non-negative.")

    for core_start in range(0, total_frames, core_frame_count):
        core_end = min(core_start + core_frame_count, total_frames)
        input_start = max(0, core_start - context_frames)
        input_end = min(total_frames, core_end + context_frames)
        yield core_start, core_end, input_start, input_end
