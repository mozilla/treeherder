import { useEffect, useState } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChevronDown, faChevronUp } from '@fortawesome/free-solid-svg-icons';
import { Alert, Button } from 'react-bootstrap';

import NotificationList from '../../shared/NotificationList';
import { useNotificationStore } from '../../shared/stores/notificationStore';
import { MAX_TRANSIENT_AGE } from '../../helpers/notifications';

import '../../css/treeherder-notifications.css';

export const COLLAPSED_LIMIT = 2;

const PerfNotifications = () => {
  const notifications = useNotificationStore((state) => state.notifications);
  const clearNotification = useNotificationStore(
    (state) => state.clearNotification,
  );
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const { clearExpiredNotifications } = useNotificationStore.getState();
    const id = setInterval(clearExpiredNotifications, MAX_TRANSIENT_AGE);
    return () => clearInterval(id);
  }, []);

  const toggleExpanded = () => setExpanded((isExpanded) => !isExpanded);

  const hasOverflow = notifications.length > COLLAPSED_LIMIT;

  // Start collapsed again once later notifications come in.
  useEffect(() => {
    if (!hasOverflow) setExpanded(false);
  }, [hasOverflow]);

  // Newest notifications come first, so the visible ones keep their store index.
  const visibleNotifications =
    hasOverflow && !expanded
      ? notifications.slice(0, COLLAPSED_LIMIT)
      : notifications;

  return (
    <ul id="notification-box" className="list-unstyled">
      {visibleNotifications.map((notification, idx) => (
        <li key={`${notification.created}-${idx}`}>
          <Alert variant={notification.severity}>
            <FontAwesomeIcon
              icon={NotificationList.getIcon(notification.severity)}
              title={notification.severity}
            />
            <span className="ms-1">{notification.message}</span>
            {notification.url && notification.linkText && (
              <span>
                <a href={notification.url}>{notification.linkText}</a>
              </span>
            )}
            <Button
              variant={
                notification.sticky ? 'outline-secondary' : 'outline-light'
              }
              onClick={() => clearNotification(idx)}
              className="close ms-3 pt-1 float-end"
            >
              x
            </Button>
          </Alert>
        </li>
      ))}
      {hasOverflow && (
        <li>
          <Alert
            variant="secondary"
            role="button"
            tabIndex={0}
            onClick={toggleExpanded}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                toggleExpanded();
              }
            }}
          >
            <FontAwesomeIcon icon={expanded ? faChevronUp : faChevronDown} />
            <span className="ms-1">
              {expanded ? 'Show less' : `Show all (${notifications.length})`}
            </span>
          </Alert>
        </li>
      )}
    </ul>
  );
};

export default PerfNotifications;
