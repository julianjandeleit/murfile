import unittest

from scripts.dac_chunking import contextual_frame_ranges


class ContextualFrameRangesTests(unittest.TestCase):
    def test_chunks_cover_each_core_frame_once_with_context(self):
        ranges = list(contextual_frame_ranges(8, 3, 2))

        self.assertEqual(
            ranges,
            [
                (0, 3, 0, 5),
                (3, 6, 1, 8),
                (6, 8, 4, 8),
            ],
        )
        self.assertEqual(
            [frame for start, end, _, _ in ranges for frame in range(start, end)],
            list(range(8)),
        )

    def test_rejects_empty_audio_and_nonpositive_chunk_size(self):
        with self.assertRaises(ValueError):
            list(contextual_frame_ranges(0, 3, 2))
        with self.assertRaises(ValueError):
            list(contextual_frame_ranges(8, 0, 2))

    def test_playback_windows_have_bounded_core_and_context(self):
        ranges = list(contextual_frame_ranges(400, 172, 20))

        self.assertEqual(ranges, [
            (0, 172, 0, 192),
            (172, 344, 152, 364),
            (344, 400, 324, 400),
        ])


if __name__ == "__main__":
    unittest.main()
