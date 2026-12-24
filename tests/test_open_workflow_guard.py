import unittest

from backend.services.canvas_mcp_bridge import CanvasMcpError, CanvasMcpService

TOKEN = 'canvas-mcp-test-token-0123456789abcdef'


class OpenWorkflowGuardTests(unittest.TestCase):
    def test_refuses_to_edit_the_workflow_open_in_the_window(self):
        service = CanvasMcpService(TOKEN)
        service.set_open_workflows(['wf-open'])
        with self.assertRaises(CanvasMcpError) as caught:
            service.call('edit_canvas', {'workflowId': 'wf-open', 'revision': 'rev-1', 'plan': {'version': 1, 'steps': []}})
        self.assertEqual(caught.exception.code, 'workflow_open')

    def test_allows_a_workflow_that_is_not_open(self):
        service = CanvasMcpService(TOKEN)
        service.set_open_workflows(['wf-open'])
        with self.assertRaises(CanvasMcpError) as caught:
            service.call('read_canvas', {'workflowId': 'wf-other', 'revision': 'rev-1'})
        self.assertNotEqual(getattr(caught.exception, 'code', None), 'workflow_open')


if __name__ == '__main__':
    unittest.main()
