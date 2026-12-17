import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.config import settings
from app.services.models import get_model, get_model_def, model_path_for
from app.services.v_router import registration_payload


class WeightIdentityTests(unittest.TestCase):
    def test_only_present_quantization_is_advertised_and_loadable(self):
        for present, missing in (("q4_0", "q8_0"), ("q8_0", "q4_0")):
            with self.subTest(present=present), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                item = get_model_def("sd15", present)
                current = root / "export" / item["source"] / item["model_id"] / "current"
                snapshot = root / "snapshot"
                snapshot.mkdir()
                current.parent.mkdir(parents=True)
                current.symlink_to(snapshot)
                weight = current / item["files"][0]
                weight.write_bytes(b"gguf")
                with patch.object(settings, "modelhub_root", root):
                    payload = registration_payload([get_model("sd15").model_dump()])
                    self.assertEqual([m["id"] for m in payload["scheduler"]["async_models"]], ["sd15@" + present])
                    self.assertTrue(model_path_for("sd15", present).samefile(weight))
                    with self.assertRaises(FileNotFoundError):
                        model_path_for("sd15", missing)
                for content in (b"gguf", b"", None):
                    if content is None:
                        current.unlink()
                    else:
                        weight.write_bytes(content)
                    with self.assertRaises(FileNotFoundError):
                        model_path_for("sd15", missing if content else present, modelhub_root=root)
