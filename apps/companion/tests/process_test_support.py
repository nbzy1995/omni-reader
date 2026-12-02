"""Prerequisites for real subprocess tests, never a simulated cleanup pass."""
from owned_process import ProcessControlError, ensure_process_control


def require_process_control(test):
    try:
        ensure_process_control()
    except ProcessControlError as error:
        if error.code not in {'PROCESS_OBSERVATION_UNAVAILABLE', 'PROCESS_CONTROL_UNAVAILABLE',
                              'PROCESS_OWNERSHIP_UNAVAILABLE'}:
            raise
        test.skipTest(f'Real owned-process execution unavailable: {error.code}: {error}')
